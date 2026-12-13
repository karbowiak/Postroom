//! The alarm schedule: the event alerts due in the coming weeks, and the notices they become.
//!
//! Every minute each user's schedule is checked against what it was built from: when their
//! calendars or their time zone changed, or every few hours as time moves on, it is built again from
//! the occurrences with alerts in the next 35 days. Every few seconds the alerts that came due
//! become notices for the user's devices, through the push deliveries new mail uses. An alert fires
//! once; one overdue by more than a quarter of an hour (the server was down) is dropped.

use anyhow::Result;
use jiff::{Timestamp, tz::TimeZone};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use super::{alerts::Alert, calendar_read, preferences};
use crate::{auth, imap, push, storage::Store};

#[cfg(test)]
mod tests;

const DAY: i64 = 86_400;
/// How far ahead the schedule reaches: the alerts of occurrences in the next 35 days.
const HORIZON: i64 = 35 * DAY;
/// A schedule this old is built again, so that later occurrences come in.
const REBUILD_MS: i64 = 6 * 3_600_000;
/// An alert overdue by more than this does not fire.
const LATE_MS: i64 = 15 * 60_000;

/// Builds each user's schedule again when what it comes from changed (cron, every minute).
pub(crate) async fn refresh_all(store: &Store) -> Result<()> {
    each_user(store, async |_, db, at| refresh(db, at).await).await
}

/// Turns each user's due alerts into notices (cron, every few seconds).
pub(crate) async fn fire_all(store: &Store) -> Result<()> {
    each_user(store, async |user, db, at| fire(store, user, db, at).await).await
}

async fn each_user(
    store: &Store,
    work: impl AsyncFn(i64, &SqlitePool, i64) -> Result<()>,
) -> Result<()> {
    let mut error = None;
    for user in imap::active_users(store).await? {
        let result = async {
            if let Some(mailbox) = store.existing_mailbox(user).await? {
                work(user, &mailbox.db, auth::now()).await?;
            }
            Ok::<(), anyhow::Error>(())
        }
        .await;
        if let Err(failure) = result {
            error.get_or_insert(failure);
        }
    }
    error.map_or(Ok(()), Err)
}

pub(super) async fn refresh(db: &SqlitePool, at: i64) -> Result<()> {
    let zone = preferences::time_zone(&mut *db.acquire().await?).await?;
    let zone_name = zone.iana_name().unwrap_or("UTC").to_owned();
    let print = fingerprint(db, &zone_name).await?;
    let state: Option<(String, i64)> =
        sqlx::query_as("SELECT fingerprint,built_at FROM event_alarm_state WHERE id=1")
            .fetch_optional(db)
            .await?;
    if state.is_some_and(|(built_from, built_at)| built_from == print && at - built_at < REBUILD_MS)
    {
        return Ok(());
    }
    let now = at / 1000;
    let mut alarms = Vec::new();
    for (item, occurrence) in calendar_read::upcoming(db, now - 2 * DAY, now + HORIZON).await? {
        let (start, end) = occurrence.instants;
        let (Some(start), Some(end)) = (
            instant(&zone_name, start, occurrence.local()),
            instant(&zone_name, end, occurrence.local()),
        ) else {
            continue;
        };
        let notice = serde_json::to_string(&prepared(&occurrence, start, &zone))?;
        for (index, alert) in occurrence.alerts().iter().enumerate() {
            let Some(fire_at) = fires(alert, start, end).map(|second| second * 1000) else {
                continue;
            };
            if fire_at < at - LATE_MS || fire_at > at + HORIZON * 1000 {
                continue;
            }
            // The fire time is part of the key: a changed alert fires again.
            alarms.push((
                format!("{}#{index}@{fire_at}", occurrence.id()),
                item,
                fire_at,
                end * 1000,
                notice.clone(),
            ));
        }
    }
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM event_alarms WHERE fired_at IS NULL OR ends_at<?")
        .bind(at - 2 * DAY * 1000)
        .execute(&mut *tx)
        .await?;
    for (key, item, fire_at, ends_at, notice) in alarms {
        sqlx::query(
            "INSERT INTO event_alarms(key,item_id,fire_at,ends_at,notice) VALUES (?,?,?,?,?)
             ON CONFLICT(key) DO NOTHING",
        )
        .bind(key)
        .bind(item)
        .bind(fire_at)
        .bind(ends_at)
        .bind(notice)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO event_alarm_state(id,fingerprint,built_at) VALUES (1,?,?)
         ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,built_at=excluded.built_at",
    )
    .bind(print)
    .bind(at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn fire(store: &Store, user: i64, db: &SqlitePool, at: i64) -> Result<()> {
    let due: Vec<(String, i64, i64, String)> = sqlx::query_as(
        "SELECT key,fire_at,ends_at,notice FROM event_alarms WHERE fired_at IS NULL AND fire_at<=?
         ORDER BY fire_at LIMIT 50",
    )
    .bind(at)
    .fetch_all(db)
    .await?;
    for (key, fire_at, ends_at, notice) in due {
        if fire_at >= at - LATE_MS
            && let Ok(prepared) = serde_json::from_str::<push::Prepared>(&notice)
        {
            let id = data_encoding::HEXLOWER.encode(&Sha256::digest(format!("alarm:{user}:{key}")));
            // Shown until the event ends, and for an hour at least.
            push::enqueue(store, user, &id, &prepared, at, ends_at.max(at + 3_600_000)).await?;
        }
        sqlx::query("UPDATE event_alarms SET fired_at=? WHERE key=?")
            .bind(at)
            .bind(&key)
            .execute(db)
            .await?;
    }
    Ok(())
}

/// What the schedule is built from: the calendar objects with alarms (as their versions say) and
/// the time zone.
async fn fingerprint(db: &SqlitePool, zone: &str) -> Result<String> {
    let rows: Vec<(i64, Option<String>, i64, i64)> = sqlx::query_as(
        "SELECT i.id,i.etag,i.generation,length(i.raw) FROM items i JOIN collections c ON c.id=i.collection_id
         WHERE c.kind='calendar' AND instr(i.raw,'VALARM')>0 ORDER BY i.id",
    )
    .fetch_all(db)
    .await?;
    let mut hash = Sha256::new();
    hash.update(zone.as_bytes());
    for (id, etag, generation, length) in rows {
        hash.update(
            format!("\n{id}/{}/{generation}/{length}", etag.unwrap_or_default()).as_bytes(),
        );
    }
    Ok(data_encoding::HEXLOWER.encode(&hash.finalize()))
}

/// When an alert fires, in Unix seconds, for an occurrence from `start` to `end`.
fn fires(alert: &Alert, start: i64, end: i64) -> Option<i64> {
    match (alert.offset, alert.at.as_deref()) {
        (Some(offset), _) => Some(if alert.from_end { end } else { start } + offset),
        (None, Some(at)) => at.parse::<Timestamp>().ok().map(|time| time.as_second()),
        _ => None,
    }
}

/// An occurrence's instant in Unix seconds: a wall-clock time (a date, a floating time) placed in
/// the user's time zone.
fn instant(zone: &str, seconds: i64, wall_clock: bool) -> Option<i64> {
    if !wall_clock {
        return Some(seconds);
    }
    super::timezone::to_utc(zone, seconds).ok()
}

/// The notice an occurrence's alerts show: its title, when it is and where, and a link to it.
fn prepared(occurrence: &calendar_read::Occurrence, start: i64, zone: &TimeZone) -> push::Prepared {
    let title = occurrence.summary().trim();
    let when = Timestamp::from_second(start)
        .map(|time| {
            let local = time.to_zoned_datetime(zone.clone());
            if occurrence.all_day() {
                local.strftime("%a %-d %b, all day").to_string()
            } else {
                local.strftime("%a %-d %b, %H:%M").to_string()
            }
        })
        .unwrap_or_default();
    let location = occurrence.location().trim();
    push::Prepared {
        title: if title.is_empty() {
            "Event".into()
        } else {
            title.chars().take(120).collect()
        },
        body: if location.is_empty() {
            when
        } else {
            format!("{when} · {location}")
        }
        .chars()
        .take(320)
        .collect(),
        url: format!("/calendar/{}", occurrence.id().replace(':', "%3A")),
    }
}
