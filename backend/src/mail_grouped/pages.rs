use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use jiff::{Timestamp, civil::Date, tz::TimeZone};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, QueryBuilder, Sqlite, types::Json as SqlJson};

use super::{
    ApiError, BundleMembersPage, BundleTag, GroupedCard, GroupedDay, GroupedMailPage,
    GroupedMessage, ReadSnapshot, Scope, StatusCode, TagColor, bad_filters, scope::LISTED,
};

const DEFAULT_ZONE: &str = "Europe/Copenhagen";
const ROW_LIMIT: usize = 50;
const BYTE_LIMIT: usize = 100 * 1024;

/// The IANA zone for local days, Europe/Copenhagen when `name` is absent. The Inbox routes and
/// the archive review share it.
pub(crate) fn zone(name: Option<&str>) -> Result<TimeZone, ApiError> {
    let name = name.unwrap_or(DEFAULT_ZONE);
    if name.len() > 64 || name.is_empty() {
        return Err(bad_filters());
    }
    TimeZone::get(name).map_err(|_| bad_filters())
}

fn zone_name(zone: &TimeZone) -> &str {
    // The routes only construct zones by IANA name.
    zone.iana_name().unwrap_or("UTC")
}

pub(super) fn parse_day(day: &str) -> Option<Date> {
    if day.len() != 10 || day.as_bytes()[4] != b'-' || day.as_bytes()[7] != b'-' {
        return None;
    }
    day.parse().ok()
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Position {
    sent_at: i64,
    id: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {
    key: String,
    ceiling: i64,
    pub day: String,
    pub position: Option<Position>,
}

pub(super) fn cursor_key(
    user: i64,
    scope: &Scope,
    zone: &TimeZone,
    member: Option<(&str, i64)>,
) -> Result<String, ApiError> {
    let input =
        serde_json::to_vec(&(user, scope, zone_name(zone), member)).map_err(ApiError::internal)?;
    Ok(URL_SAFE_NO_PAD.encode(&Sha256::digest(input)[..16]))
}

pub(super) fn bad_cursor() -> ApiError {
    ApiError(
        StatusCode::BAD_REQUEST,
        "Invalid grouped mail cursor.".into(),
    )
}

pub(super) fn read_cursor(
    raw: Option<&str>,
    key: &str,
    zone: &TimeZone,
) -> Result<Option<Cursor>, ApiError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.len() > 512 || raw.is_empty() {
        return Err(bad_cursor());
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| bad_cursor())?;
    let cursor: Cursor = serde_json::from_slice(&bytes).map_err(|_| bad_cursor())?;
    let day = parse_day(&cursor.day).ok_or_else(bad_cursor)?;
    let window = DayWindow::new(day, zone).map_err(|_| bad_cursor())?;
    if cursor.key != key
        || cursor.ceiling < 0
        || cursor.position.is_some_and(|position| {
            position.id <= 0
                || position.id > cursor.ceiling
                || !(window.start..window.end).contains(&position.sent_at)
        })
    {
        return Err(bad_cursor());
    }
    Ok(Some(cursor))
}

fn next_cursor(key: &str, ceiling: i64, day: &str, position: Option<Position>) -> Result<String> {
    let cursor = Cursor {
        key: key.to_owned(),
        ceiling,
        day: day.to_owned(),
        position,
    };
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor)?))
}

#[derive(Serialize)]
struct DayWindow {
    day: String,
    start: i64,
    end: i64,
}

impl DayWindow {
    fn new(day: Date, zone: &TimeZone) -> Result<Self> {
        let start = midnight(day, zone)?;
        let end = match day.tomorrow() {
            Ok(next) => midnight(next, zone)?,
            Err(_) => Timestamp::MAX.as_second() + 1,
        };
        Ok(Self {
            day: day.to_string(),
            start,
            end,
        })
    }
}

fn midnight(day: Date, zone: &TimeZone) -> Result<i64> {
    Ok(day.to_zoned_datetime(zone.clone())?.timestamp().as_second())
}

fn day_of(timestamp: i64, zone: &TimeZone) -> Result<Date> {
    Ok(Timestamp::from_second(timestamp)?
        .to_zoned_datetime(zone.clone())
        .date())
}

const WINNER: &str = "(SELECT t.id FROM message_tags a JOIN tags t ON t.id=a.tag_id
    WHERE a.message_id=p.message_id AND a.state='accepted' AND t.bundle=1
    ORDER BY t.position,t.id LIMIT 1)";

const CARD_COLUMNS: &str = "s.id,p.id AS placement_id,p.revision,f.account_id,p.sent_at,
    strftime('%Y-%m-%dT%H:%M:%fZ',p.sent_at,'unixepoch') AS date,
    substr(s.from_address,1,256) AS sender,substr(s.from_name,1,256) AS sender_name,substr(s.subject,1,256) AS subject,substr(s.snippet,1,240) AS snippet,
    NOT p.seen AS unread,p.flagged AS starred,s.has_attachments,
    (SELECT json_group_array(json_object('id',id,'name',name,'color',color,'state',state)) FROM (
        SELECT t.id,substr(t.name,1,40) AS name,t.color,a.state
        FROM message_tags a JOIN tags t ON t.id=a.tag_id
        WHERE a.message_id=s.id AND a.state<>'rejected' ORDER BY t.name,t.id LIMIT 2
    )) AS tags,
    (SELECT count(*) FROM message_tags a
     WHERE a.message_id=s.id AND a.state<>'rejected') AS tag_count";

fn card_columns(sql: &mut QueryBuilder<Sqlite>) {
    sql.push(CARD_COLUMNS)
        .push(",(SELECT CASE WHEN ")
        .push(super::highlights::CLASSIFIED_SENSITIVE)
        .push("
             THEN nullif((SELECT json_group_array(json(v.value) ORDER BY v.key) FROM json_each(h.facts) v
                        WHERE json_extract(v.value,'$.kind') IN ('event','documents','shipment')
                          AND json_extract(v.value,'$.trackingNumber') IS NULL),'[]')
           WHEN json_array_length(h.model_facts)>0 AND json_array_length(h.facts)<4
             AND NOT EXISTS(SELECT 1 FROM json_each(h.facts) v WHERE json_extract(v.value,'$.kind')<>'documents')
             AND (SELECT value FROM configuration WHERE key='ai.highlights.enabled')='true'
             AND h.model_generation=coalesce((SELECT CAST(value AS INTEGER) FROM configuration
                                                WHERE key='ai.highlights.generation'),1)
             THEN json_insert(h.facts,'$[#]',json_extract(h.model_facts,'$[0]'))
           ELSE nullif(h.facts,'[]') END
           FROM highlights h WHERE h.message_id=s.id AND coalesce(f.role_override,f.role,lower(f.path))='inbox'
             AND s.body_cached=1 AND s.size BETWEEN 0 AND 10485760
             AND NOT (p.deleted OR p.junk OR p.draft) AND h.extractor_revision=")
        .push_bind(super::highlights::REVISION)
        .push(") AS highlights");
}

#[derive(FromRow)]
struct CardRow {
    #[sqlx(flatten)]
    message: GroupedMessage,
    sent_at: i64,
}

impl CardRow {
    fn position(&self) -> Position {
        Position {
            sent_at: self.sent_at,
            id: self.message.message.placement_id,
        }
    }
}

#[derive(FromRow)]
struct GroupRow {
    #[sqlx(flatten)]
    row: CardRow,
    day: String,
    day_total: i64,
    day_unread: i64,
    bundle_id: Option<i64>,
    bundle_name: Option<String>,
    bundle_color: Option<TagColor>,
    bundle_total: i64,
    bundle_unread: i64,
    bundle_starred: bool,
}

impl GroupRow {
    fn card(&self) -> GroupedCard {
        match (self.bundle_id, &self.bundle_name, self.bundle_color) {
            (Some(id), Some(name), Some(color)) if self.bundle_total > 1 => GroupedCard::Bundle {
                tag: BundleTag {
                    id,
                    name: name.clone(),
                    color,
                },
                newest: self.row.message.message.clone(),
                total: self.bundle_total,
                unread: self.bundle_unread,
                starred: self.bundle_starred,
            },
            _ => GroupedCard::Message {
                message: self.row.message.clone(),
            },
        }
    }
}

async fn ceiling(snapshot: &mut ReadSnapshot, cursor: Option<&Cursor>) -> Result<i64, sqlx::Error> {
    if let Some(cursor) = cursor {
        return Ok(cursor.ceiling);
    }
    sqlx::query_scalar("SELECT coalesce(max(id),0) FROM placements")
        .fetch_one(&mut *snapshot.db)
        .await
}

fn time_scope(sql: &mut QueryBuilder<Sqlite>, scope: &Scope, held: &[i64], ceiling: i64) {
    scope.restrict(sql, held);
    sql.push(" AND p.id<=")
        .push_bind(ceiling)
        .push(" AND p.sent_at BETWEEN ")
        .push_bind(Timestamp::MIN.as_second())
        .push(" AND ")
        .push_bind(Timestamp::MAX.as_second());
}

async fn probe_days(
    snapshot: &mut ReadSnapshot,
    scope: &Scope,
    zone: &TimeZone,
    ceiling: i64,
    before: Option<i64>,
) -> Result<Vec<DayWindow>> {
    let mut sql = QueryBuilder::new("SELECT p.sent_at");
    sql.push(LISTED);
    time_scope(&mut sql, scope, &snapshot.held, ceiling);
    if let Some(before) = before {
        sql.push(" AND p.sent_at<").push_bind(before);
    }
    sql.push(" ORDER BY p.sent_at DESC,p.id DESC LIMIT ")
        .push_bind(ROW_LIMIT as i64 + 1);
    let timestamps: Vec<i64> = sql
        .build_query_scalar()
        .fetch_all(&mut *snapshot.db)
        .await?;
    let mut dates = timestamps
        .into_iter()
        .map(|timestamp| day_of(timestamp, zone))
        .collect::<Result<Vec<_>>>()?;
    dates.sort_unstable_by(|a, b| b.cmp(a));
    dates.dedup();
    dates
        .into_iter()
        .map(|day| DayWindow::new(day, zone))
        .collect()
}

async fn has_older(
    snapshot: &mut ReadSnapshot,
    scope: &Scope,
    ceiling: i64,
    before: i64,
) -> Result<bool, sqlx::Error> {
    let mut sql = QueryBuilder::new("SELECT EXISTS(SELECT 1");
    sql.push(LISTED);
    time_scope(&mut sql, scope, &snapshot.held, ceiling);
    sql.push(" AND p.sent_at<").push_bind(before).push(")");
    sql.build_query_scalar().fetch_one(&mut *snapshot.db).await
}

async fn group_rows(
    snapshot: &mut ReadSnapshot,
    scope: &Scope,
    ceiling: i64,
    windows: &[DayWindow],
    position: Option<Position>,
) -> Result<Vec<GroupRow>, sqlx::Error> {
    let mut sql = QueryBuilder::new(
        "WITH windows AS (
        SELECT value->>'day' AS day,value->>'start' AS start,value->>'end' AS end FROM json_each(",
    );
    sql.push_bind(SqlJson(windows))
        .push(
            ")), scoped AS MATERIALIZED (
        SELECT p.id,p.sent_at,NOT p.seen AS unread,p.flagged,w.day,",
        )
        .push(if scope.tag_id.is_some() {
            "NULL"
        } else {
            WINNER
        })
        .push(" AS bundle_id")
        .push(LISTED)
        .push(" JOIN windows w ON p.sent_at>=w.start AND p.sent_at<w.end");
    time_scope(&mut sql, scope, &snapshot.held, ceiling);
    // Keep an indexed date range even if SQLite visits messages before the JSON windows.
    if let (Some(newest), Some(oldest)) = (windows.first(), windows.last()) {
        sql.push(" AND p.sent_at>=")
            .push_bind(oldest.start)
            .push(" AND p.sent_at<")
            .push_bind(newest.end);
    }
    sql.push("), ranked AS (
        SELECT scoped.*,count(*) OVER members AS bundle_total,sum(unread) OVER members AS bundle_unread,
            max(flagged) OVER members AS bundle_starred,
            row_number() OVER (members ORDER BY sent_at DESC,id DESC) AS position,
            count(*) OVER local_day AS day_total,sum(unread) OVER local_day AS day_unread
        FROM scoped WINDOW local_day AS (PARTITION BY day),
            members AS (PARTITION BY day,bundle_id,CASE WHEN bundle_id IS NULL THEN id END)
    ), page AS MATERIALIZED (SELECT * FROM ranked WHERE position=1");
    if let Some(position) = position {
        sql.push(" AND (sent_at,id)<(")
            .push_bind(position.sent_at)
            .push(",")
            .push_bind(position.id)
            .push(")");
    }
    sql.push(" ORDER BY sent_at DESC,id DESC LIMIT ")
        .push_bind(ROW_LIMIT as i64 + 1)
        .push(") SELECT ");
    card_columns(&mut sql);
    sql.push(",r.day,r.day_total,r.day_unread,r.bundle_id,r.bundle_total,r.bundle_unread,r.bundle_starred,
            substr(t.name,1,40) AS bundle_name,t.color AS bundle_color
        FROM page r JOIN placements p ON p.id=r.id JOIN messages s ON s.id=p.message_id JOIN folders f ON f.id=p.folder_id LEFT JOIN tags t ON t.id=r.bundle_id
        ORDER BY p.sent_at DESC,p.id DESC");
    sql.build_query_as().fetch_all(&mut *snapshot.db).await
}

// Whole-day and bundle counts are calculated before cutting the page at a
// representative message. The initial raw-row probe avoids ranking old days.
pub(super) async fn grouped(
    snapshot: &mut ReadSnapshot,
    scope: &Scope,
    zone: &TimeZone,
    key: &str,
    mut cursor: Option<Cursor>,
) -> Result<GroupedMailPage> {
    let ceiling = ceiling(snapshot, cursor.as_ref()).await?;
    let (rows, older_day) = loop {
        let position = cursor.as_ref().and_then(|cursor| cursor.position);
        let day = cursor.as_ref().and_then(|cursor| parse_day(&cursor.day));
        let windows = match (position, day) {
            (Some(_), Some(day)) => vec![DayWindow::new(day, zone)?],
            _ => {
                probe_days(
                    snapshot,
                    scope,
                    zone,
                    ceiling,
                    day.map(|day| midnight(day, zone)).transpose()?,
                )
                .await?
            }
        };
        let Some(earliest) = windows.last() else {
            break (Vec::new(), None);
        };
        let rows = group_rows(snapshot, scope, ceiling, &windows, position).await?;
        let older =
            rows.len() <= ROW_LIMIT && has_older(snapshot, scope, ceiling, earliest.start).await?;
        // A live tag or flag change can empty a continued day between requests.
        if rows.is_empty() && position.is_some() && older {
            if let Some(cursor) = &mut cursor {
                cursor.position = None;
            }
            continue;
        }
        break (rows, older.then(|| earliest.day.clone()));
    };
    bounded_page(rows.len(), |size| {
        let next = match (
            size.checked_sub(1).and_then(|index| rows.get(index)),
            rows.get(size),
        ) {
            (Some(last), Some(extra)) => Some(next_cursor(
                key,
                ceiling,
                &last.day,
                (last.day == extra.day).then(|| last.row.position()),
            )?),
            _ => older_day
                .as_deref()
                .map(|day| next_cursor(key, ceiling, day, None))
                .transpose()?,
        };
        let mut days: Vec<GroupedDay> = Vec::new();
        for row in &rows[..size] {
            let card = row.card();
            if let Some(day) = days.last_mut().filter(|day| day.day == row.day) {
                day.rows.push(card);
            } else {
                days.push(GroupedDay {
                    day: row.day.clone(),
                    continued: cursor
                        .as_ref()
                        .is_some_and(|c| c.position.is_some() && c.day == row.day),
                    total: row.day_total,
                    unread: row.day_unread,
                    rows: vec![card],
                });
            }
        }
        Ok(GroupedMailPage {
            time_zone: zone_name(zone).into(),
            days,
            next_cursor: next,
        })
    })
}

pub(super) async fn members(
    snapshot: &mut ReadSnapshot,
    scope: &Scope,
    zone: &TimeZone,
    day: Date,
    tag: i64,
    key: &str,
    cursor: Option<Cursor>,
) -> Result<BundleMembersPage> {
    let ceiling = ceiling(snapshot, cursor.as_ref()).await?;
    let window = DayWindow::new(day, zone)?;
    let mut sql = QueryBuilder::new("WITH page AS MATERIALIZED (SELECT p.id,p.sent_at");
    sql.push(LISTED);
    time_scope(&mut sql, scope, &snapshot.held, ceiling);
    sql.push(" AND p.sent_at>=")
        .push_bind(window.start)
        .push(" AND p.sent_at<")
        .push_bind(window.end)
        .push(" AND ")
        .push(WINNER)
        .push("=")
        .push_bind(tag);
    if let Some(position) = cursor.and_then(|cursor| cursor.position) {
        sql.push(" AND (p.sent_at,p.id)<(")
            .push_bind(position.sent_at)
            .push(",")
            .push_bind(position.id)
            .push(")");
    }
    sql.push(" ORDER BY p.sent_at DESC,p.id DESC LIMIT ")
        .push_bind(ROW_LIMIT as i64 + 1)
        .push(") SELECT ");
    card_columns(&mut sql);
    sql.push(" FROM page r JOIN placements p ON p.id=r.id JOIN messages s ON s.id=p.message_id JOIN folders f ON f.id=p.folder_id ORDER BY p.sent_at DESC,p.id DESC");
    let rows: Vec<CardRow> = sql.build_query_as().fetch_all(&mut *snapshot.db).await?;
    bounded_page(rows.len(), |size| {
        let next = if rows.len() > size {
            let last = rows.get(size - 1).context("empty continuation page")?;
            Some(next_cursor(
                key,
                ceiling,
                &window.day,
                Some(last.position()),
            )?)
        } else {
            None
        };
        Ok(BundleMembersPage {
            time_zone: zone_name(zone).into(),
            messages: rows[..size].iter().map(|row| row.message.clone()).collect(),
            next_cursor: next,
        })
    })
}

fn bounded_page<T: Serialize>(count: usize, build: impl Fn(usize) -> Result<T>) -> Result<T> {
    let mut size = count.min(ROW_LIMIT);
    loop {
        let page = build(size)?;
        if size <= 1 || serde_json::to_vec(&page)?.len() <= BYTE_LIMIT {
            return Ok(page);
        }
        size -= 1;
    }
}
