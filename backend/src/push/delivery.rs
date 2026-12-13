use futures_util::{StreamExt, stream};
use sqlx::{FromRow, SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::{
    ApiError, ClaimedNotices, Device, EncryptedSubscription, FcmSubscription, Notice, Session,
    StatusCode, Transport, internal, missing, problem,
    provider::{self, Failure},
    secret_scope,
};
use crate::{
    auth,
    db::work::{self, Kind},
    search_ai::classifier,
    secrets,
    storage::{Store, token_digest},
};

pub(super) const DELIVERY_LIFETIME_MS: i64 = 3_600_000;
const ARRIVAL_GRACE: i64 = 3_000;
const TEST_LIFETIME: i64 = 300_000;
const DESKTOP_BATCH: i64 = 20;
const BACKGROUND_BATCH: i64 = 20;
const LEASE_MS: i64 = 120_000;
pub(super) const OUTCOME_WINDOW_MS: i64 = 86_400_000;

async fn fan_out(store: &Store, user: i64, db: &SqlitePool, at: i64) -> anyhow::Result<()> {
    // Most passes, every 3 seconds, find nothing to send: they take no write lock.
    if !work::due(&mut *db.acquire().await?, Kind::Notify).await? {
        return Ok(());
    }
    // The lease keeps the work this pass's until it finishes or fails it below, after the server
    // writes commit. No mailbox write lock is held while this waits for the server's. Replaying
    // a committed delivery, as after a crash, is safe because its device and notice key, or its
    // outcome, already exists.
    let batch = {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let batch = work::claim(&mut tx, Kind::Notify, 80, 120).await?;
        tx.commit().await?;
        batch
    };
    if batch.is_empty() {
        return Ok(());
    }
    let mut mailbox = db.acquire().await?;
    let classifying: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM work WHERE kind='classify' AND state IN ('queued','running'))",
    )
    .fetch_one(&mut *mailbox)
    .await?;
    let held = if classifying {
        classifier::held_arrivals(
            &mut mailbox,
            &store.server,
            user,
            at,
            classifier::HoldScope::AnyFolder,
        )
        .await?
    } else {
        Vec::new()
    };
    // Each item's end: done (None), or failed with a reason and maybe a time to try again.
    type Failure = (&'static str, Option<i64>);
    let mut ends: Vec<(i64, Option<Failure>)> = Vec::with_capacity(batch.len());
    let mut arrivals = Vec::new();
    for item in batch {
        let Some(message) = item
            .target
            .strip_prefix("message:")
            .and_then(|id| id.parse::<i64>().ok())
            .filter(|id| *id > 0)
        else {
            ends.push((item.id, Some(("Invalid notification target", None))));
            continue;
        };
        if held.contains(&message) {
            ends.push((
                item.id,
                Some(("Waiting for classification", Some(at / 1000 + 1))),
            ));
            continue;
        }
        let arrival: Option<(String, i64)> =
            sqlx::query_as("SELECT identity, arrived_at * 1000 FROM messages WHERE id=?")
                .bind(message)
                .fetch_optional(&mut *mailbox)
                .await?;
        if let Some((identity, arrived_at)) = arrival
            && arrived_at + DELIVERY_LIFETIME_MS > at
        {
            arrivals.push((message, identity, arrived_at));
        }
        ends.push((item.id, None));
    }
    drop(mailbox);
    let mut tx = store.server.begin_with("BEGIN IMMEDIATE").await?;
    for (message, identity, arrived_at) in arrivals {
        let notice = data_encoding::HEXLOWER.encode(&token_digest(&identity));
        sqlx::query(
            "INSERT INTO push_deliveries(device_id,user_id,notice_id,message_id,available_at,expires_at)
             SELECT d.id,d.user_id,?,?,?,? FROM push_devices d
             JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
             JOIN users u ON u.id=d.user_id
             WHERE d.user_id=? AND d.created_at/1000<=?/1000 AND s.expires_at>? AND u.disabled_at IS NULL
               AND NOT EXISTS(SELECT 1 FROM push_outcomes o
                   WHERE (o.user_id,o.device_id,o.notice_id)=(d.user_id,d.id,?))
             ON CONFLICT(device_id,notice_id) DO NOTHING"
        ).bind(&notice).bind(message).bind(arrived_at + ARRIVAL_GRACE).bind(arrived_at + DELIVERY_LIFETIME_MS)
            .bind(user).bind(arrived_at).bind(at).bind(&notice).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    let mut mailbox = db.begin_with("BEGIN IMMEDIATE").await?;
    for (id, failure) in ends {
        match failure {
            None => work::finish(&mut mailbox, id).await?,
            Some((reason, retry_at)) => work::fail(&mut mailbox, id, reason, retry_at).await?,
        }
    }
    mailbox.commit().await?;
    Ok(())
}

/// Queues a notice that is not about a message (an event's alert) for every device of `user`, as
/// new mail's notices are queued. `notice` names it: a device gets it once.
pub(crate) async fn enqueue(
    store: &Store,
    user: i64,
    notice: &str,
    prepared: &Prepared,
    at: i64,
    expires_at: i64,
) -> anyhow::Result<()> {
    let text = serde_json::to_string(prepared)?;
    sqlx::query(
        "INSERT INTO push_deliveries(device_id,user_id,notice_id,message_id,available_at,expires_at,notice)
         SELECT d.id,d.user_id,?,NULL,?,?,? FROM push_devices d
         JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
         JOIN users u ON u.id=d.user_id
         WHERE d.user_id=? AND s.expires_at>? AND u.disabled_at IS NULL
           AND NOT EXISTS(SELECT 1 FROM push_outcomes o WHERE (o.user_id,o.device_id,o.notice_id)=(d.user_id,d.id,?))
         ON CONFLICT(device_id,notice_id) DO NOTHING",
    )
    .bind(notice)
    .bind(at)
    .bind(expires_at)
    .bind(text)
    .bind(user)
    .bind(at)
    .bind(notice)
    .execute(&store.server)
    .await?;
    Ok(())
}

#[derive(FromRow)]
struct Pending {
    device_id: String,
    user_id: i64,
    notice_id: String,
    message_id: Option<i64>,
    expires_at: i64,
    attempts: i64,
    retry_generation: Option<String>,
    /// The prepared text of a notice that is not about a message: {"title", "body", "url"}.
    notice: Option<String>,
}

macro_rules! eligible_sql {
    ($columns:literal) => {
        concat!(
            "SELECT ", $columns,
            " FROM messages m JOIN placements p ON p.message_id=m.id JOIN folders f ON f.id=p.folder_id
               WHERE m.id=? AND coalesce(f.role_override,f.role,lower(f.path))='inbox'
                 AND p.uid_validity=f.uid_validity AND p.seen=0 AND p.deleted=0 AND p.draft=0 AND p.junk=0 AND f.selectable=1"
        )
    };
}

/// The text of a notice prepared when it came due (`push_deliveries.notice`).
#[derive(serde::Deserialize, serde::Serialize)]
pub(crate) struct Prepared {
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) url: String,
}

#[derive(FromRow)]
struct EligibleMessage {
    sender: String,
    subject: String,
    snippet: String,
}

fn test_notice(device: &Device, id: String, expires_at: i64, desktop: bool) -> Notice {
    Notice {
        id,
        account_id: device.user_id.to_string(),
        title: "Postroom".into(),
        body: "Notifications are working. New Inbox mail will appear here.".into(),
        url: "/mail/inbox".into(),
        expires_at,
        device_id: matches!(device.transport.as_str(), "unifiedpush" | "fcm")
            .then(|| device.id.clone()),
        test: desktop.then_some(true),
    }
}

async fn payload(
    db: &SqlitePool,
    device: &Device,
    item: &Pending,
    active: bool,
) -> anyhow::Result<Option<Notice>> {
    if item.expires_at <= auth::now() {
        return Ok(None);
    }
    // An event's alert: its text was prepared when it came due. It shows while the app is in front
    // too, as it is time for something; a private device shows only that an event is coming up.
    if let Some(prepared) = item
        .notice
        .as_deref()
        .and_then(|text| serde_json::from_str::<Prepared>(text).ok())
    {
        let (title, body) = if device.preview {
            (prepared.title, prepared.body)
        } else {
            (
                "Postroom".into(),
                "An event in your calendar is coming up.".into(),
            )
        };
        return Ok(Some(Notice {
            id: item.notice_id.clone(),
            account_id: device.user_id.to_string(),
            title,
            body,
            url: prepared.url,
            expires_at: item.expires_at,
            device_id: matches!(device.transport.as_str(), "unifiedpush" | "fcm")
                .then(|| device.id.clone()),
            test: None,
        }));
    }
    let Some(message_id) = item.message_id else {
        return Ok(Some(test_notice(
            device,
            item.notice_id.clone(),
            item.expires_at,
            true,
        )));
    };
    if active && !device.always_notify {
        return Ok(None);
    }
    // Eligibility is evaluated from current mail state, including after a retry. Private
    // subscriptions do not read message text into the delivery process.
    let message: Option<EligibleMessage> = sqlx::query_as(eligible_sql!(
        "CASE WHEN ? THEN coalesce(nullif(m.from_name,''),m.from_address) ELSE '' END AS sender,
                CASE WHEN ? THEN m.subject ELSE '' END AS subject,
                CASE WHEN ? THEN m.snippet ELSE '' END AS snippet"
    ))
    .bind(device.preview)
    .bind(device.preview)
    .bind(device.preview)
    .bind(message_id)
    .fetch_optional(db)
    .await?;
    Ok(message.map(|message| {
        let (title, body) = if device.preview {
            let title = if message.sender.is_empty() {
                "New mail".into()
            } else {
                message.sender.chars().take(120).collect()
            };
            let body = [message.subject.as_str(), message.snippet.as_str()]
                .into_iter()
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            (title, body.chars().take(320).collect())
        } else {
            ("Postroom".into(), "New mail in your Inbox.".into())
        };
        Notice {
            id: item.notice_id.clone(),
            account_id: device.user_id.to_string(),
            title,
            body,
            url: format!("/mail/{message_id}"),
            expires_at: item.expires_at,
            device_id: matches!(device.transport.as_str(), "unifiedpush" | "fcm")
                .then(|| device.id.clone()),
            test: None,
        }
    }))
}

const DEVICE_SELECT: &str =
    "SELECT d.id,d.user_id,d.session_id,d.transport,d.credentials,d.preview,d.always_notify,d.generation
     FROM push_devices d JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
     JOIN users a ON a.id=d.user_id
     WHERE d.id=? AND d.user_id=? AND s.expires_at>? AND a.disabled_at IS NULL";

async fn device(db: &mut SqliteConnection, user: i64, id: &str) -> sqlx::Result<Option<Device>> {
    sqlx::query_as(DEVICE_SELECT)
        .bind(id)
        .bind(user)
        .bind(auth::now())
        .fetch_optional(db)
        .await
}

pub(super) trait Sender: Sync {
    async fn send(&self, store: &Store, device: &Device, notice: &Notice) -> Result<(), Failure>;
}

struct Providers;

enum Subscription {
    Web(Transport, EncryptedSubscription),
    Fcm(FcmSubscription),
}

fn subscription(store: &Store, device: &Device) -> Result<Subscription, Failure> {
    let credentials = secrets::open(
        store.root(),
        device.user_id,
        &secret_scope(&device.id),
        &device.credentials,
    )
    .map_err(|_| Failure::Configuration)?;
    let transport = Transport::from_db(&device.transport).map_err(|_| Failure::Configuration)?;
    match transport {
        Transport::Web | Transport::Unifiedpush => {
            let subscription: EncryptedSubscription =
                serde_json::from_slice(&credentials).map_err(|_| Failure::Configuration)?;
            if subscription
                .expiration_time
                .is_some_and(|expires| expires <= auth::now() as f64)
            {
                return Err(Failure::Expired);
            }
            Ok(Subscription::Web(transport, subscription))
        }
        Transport::Fcm => serde_json::from_slice(&credentials)
            .map(Subscription::Fcm)
            .map_err(|_| Failure::Configuration),
        Transport::Desktop => Err(Failure::Configuration),
    }
}

impl Sender for Providers {
    async fn send(&self, store: &Store, device: &Device, notice: &Notice) -> Result<(), Failure> {
        match subscription(store, device)? {
            Subscription::Web(transport, subscription) => {
                provider::send_web(store, transport, &subscription, notice).await
            }
            Subscription::Fcm(subscription) => provider::send_fcm(&subscription, notice).await,
        }
    }
}

async fn update_device(
    db: &mut SqliteConnection,
    device: &Device,
    result: Result<(), Failure>,
) -> sqlx::Result<()> {
    match result {
        Ok(()) => {
            sqlx::query(
                "UPDATE push_devices SET last_delivered_at=?,last_error=NULL
                         WHERE id=? AND user_id=? AND generation=?",
            )
            .bind(auth::now())
            .bind(&device.id)
            .bind(device.user_id)
            .bind(&device.generation)
            .execute(db)
            .await?;
        }
        Err(Failure::Expired) => {
            sqlx::query("DELETE FROM push_devices WHERE id=? AND user_id=? AND generation=?")
                .bind(&device.id)
                .bind(device.user_id)
                .bind(&device.generation)
                .execute(db)
                .await?;
        }
        Err(error) => {
            sqlx::query(
                "UPDATE push_devices SET last_error=? WHERE id=? AND user_id=? AND generation=?",
            )
            .bind(error.message())
            .bind(&device.id)
            .bind(device.user_id)
            .bind(&device.generation)
            .execute(db)
            .await?;
        }
    }
    Ok(())
}

#[derive(sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
enum Outcome {
    Accepted,
    HandedOff,
    Suppressed,
    Expired,
    Rejected,
    SubscriptionExpired,
    Unavailable,
    Uncertain,
    Deferred,
}

async fn record_outcome(
    db: &mut SqliteConnection,
    item: &Pending,
    outcome: Outcome,
    at: i64,
    generation: Option<&str>,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO push_outcomes(user_id,device_id,notice_id,outcome,recorded_at,attempts,generation)
         VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,device_id,notice_id) DO UPDATE SET
            outcome=excluded.outcome,recorded_at=excluded.recorded_at,
            attempts=excluded.attempts,generation=excluded.generation",
    )
    .bind(item.user_id)
    .bind(&item.device_id)
    .bind(&item.notice_id)
    .bind(outcome)
    .bind(at)
    .bind(item.attempts)
    .bind(generation)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn retry_rejected(
    store: &Store,
    session: &Session,
    outcome_id: i64,
) -> Result<u64, ApiError> {
    let user = session.user_id();
    let Some(mailbox) = store.existing_mailbox(user).await.map_err(internal)? else {
        return Ok(0);
    };
    let mut tx = store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    session.require_live(&mut tx).await?;
    let at = auth::now();
    let candidate: Option<(String, String, i64, String)> = sqlx::query_as(
        "SELECT p.device_id,p.notice_id,p.message_id,d.generation FROM push_outcomes o
         JOIN push_deliveries p ON (p.user_id,p.device_id,p.notice_id)=(o.user_id,o.device_id,o.notice_id)
         JOIN push_devices d ON (d.id,d.user_id,d.generation)=(p.device_id,p.user_id,o.generation)
         WHERE o.id=? AND o.user_id=? AND o.outcome='rejected'
           AND p.finished=1 AND p.expires_at>? AND p.message_id IS NOT NULL AND d.transport<>'desktop'
           AND (d.always_notify OR NOT EXISTS(
               SELECT 1 FROM push_presence WHERE device_id=d.id AND active_until>?
           ))",
    )
    .bind(outcome_id).bind(user).bind(at).bind(at).fetch_optional(&mut *tx).await.map_err(internal)?;
    let Some((device_id, notice_id, message_id, generation)) = candidate else {
        return Ok(0);
    };
    let still_unread: bool = sqlx::query_scalar(concat!("SELECT EXISTS(", eligible_sql!("1"), ")"))
        .bind(message_id)
        .fetch_one(&mailbox.db)
        .await
        .map_err(internal)?;
    let current = device(&mut tx, user, &device_id).await.map_err(internal)?;
    if !still_unread || !current.is_some_and(|device| subscription(store, &device).is_ok()) {
        return Ok(0);
    }
    let at = auth::now();
    let retried = sqlx::query(
        "UPDATE push_deliveries SET finished=0,available_at=?,retry_generation=?
         WHERE user_id=? AND device_id=? AND notice_id=? AND finished=1 AND expires_at>?",
    )
    .bind(at)
    .bind(generation)
    .bind(user)
    .bind(device_id)
    .bind(notice_id)
    .bind(at)
    .execute(&mut *tx)
    .await
    .map_err(internal)?
    .rows_affected();
    if retried != 0 {
        // A later rejection receives a different outcome ID. Replaying a request
        // for the original rejection cannot queue another provider attempt.
        sqlx::query("DELETE FROM push_outcomes WHERE id=? AND user_id=?")
            .bind(outcome_id)
            .bind(user)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
    }
    tx.commit().await.map_err(internal)?;
    Ok(retried)
}

pub(super) async fn test(store: &Store, session: &Session, id: &str) -> Result<(), ApiError> {
    let mut tx = store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    session.require_live(&mut tx).await?;
    let device = device(&mut tx, session.user_id(), id)
        .await
        .map_err(internal)?
        .ok_or_else(missing)?;
    let at = auth::now();
    let notice = test_notice(
        &device,
        format!("test-{}", Uuid::new_v4()),
        at + TEST_LIFETIME,
        false,
    );
    if device.transport == "desktop" {
        sqlx::query(
            "INSERT INTO push_deliveries(device_id,user_id,notice_id,available_at,expires_at) VALUES (?,?,?,?,?)"
        ).bind(id).bind(device.user_id).bind(notice.id).bind(at).bind(notice.expires_at)
            .execute(&mut *tx).await.map_err(internal)?;
        tx.commit().await.map_err(internal)?;
        return Ok(());
    }
    tx.commit().await.map_err(internal)?;
    let result = Providers.send(store, &device, &notice).await;
    let mut conn = store.server.acquire().await.map_err(internal)?;
    update_device(&mut conn, &device, result)
        .await
        .map_err(internal)?;
    match result {
        Ok(()) => Ok(()),
        Err(Failure::Expired) => Err(problem(StatusCode::GONE, Failure::Expired.message())),
        Err(error) => Err(problem(
            StatusCode::BAD_GATEWAY,
            format!("{} Try the test again.", error.message()),
        )),
    }
}

pub(super) async fn claim_desktop(
    store: &Store,
    session: &Session,
    id: &str,
    active: bool,
) -> Result<ClaimedNotices, ApiError> {
    let user = session.user_id();
    let mailbox = store.mailbox(user).await.map_err(internal)?;
    let mut tx = store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    session.require_live(&mut tx).await?;
    let device = device(&mut tx, user, id)
        .await
        .map_err(internal)?
        .filter(|device| device.transport == "desktop" && device.session_id == session.id())
        .ok_or_else(missing)?;
    let at = auth::now();
    let pending: Vec<Pending> = sqlx::query_as(
        "SELECT device_id,user_id,notice_id,message_id,expires_at,attempts,retry_generation,notice FROM push_deliveries
         WHERE device_id=? AND user_id=? AND finished=0 AND available_at<=? AND expires_at>?
         ORDER BY available_at,notice_id LIMIT ?",
    )
    .bind(id)
    .bind(user)
    .bind(at)
    .bind(at)
    .bind(DESKTOP_BATCH + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(internal)?;
    let has_more = pending.len() as i64 > DESKTOP_BATCH;
    let mut notifications = Vec::new();
    for item in pending.into_iter().take(DESKTOP_BATCH as usize) {
        let notice = payload(&mailbox.db, &device, &item, active)
            .await
            .map_err(internal)?;
        let outcome = if let Some(notice) = notice {
            notifications.push(notice);
            Outcome::HandedOff
        } else {
            Outcome::Suppressed
        };
        record_outcome(&mut tx, &item, outcome, auth::now(), None)
            .await
            .map_err(internal)?;
        sqlx::query(
            "UPDATE push_deliveries SET finished=1 WHERE device_id=? AND user_id=? AND notice_id=?",
        )
        .bind(id)
        .bind(user)
        .bind(item.notice_id)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    }
    if !notifications.is_empty() {
        update_device(&mut tx, &device, Ok(()))
            .await
            .map_err(internal)?;
    }
    let unread = sqlx::query_scalar(
        "SELECT count(DISTINCT p.message_id) FROM placements p JOIN folders f ON f.id=p.folder_id
         WHERE coalesce(f.role_override,f.role,lower(f.path))='inbox'
           AND p.uid_validity=f.uid_validity AND p.seen=0 AND p.deleted=0 AND p.draft=0 AND p.junk=0 AND f.selectable=1",
    )
    .fetch_one(&mailbox.db)
    .await
    .map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    Ok(ClaimedNotices {
        notifications,
        unread,
        has_more: has_more.then_some(true),
    })
}

pub(crate) async fn desktop_wakes(
    store: &Store,
    user: i64,
    session: &str,
) -> anyhow::Result<Vec<String>> {
    let at = auth::now();
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT d.id FROM push_devices d JOIN sessions s ON s.id=d.session_id
         JOIN users a ON a.id=d.user_id JOIN push_deliveries p ON p.device_id=d.id
         WHERE d.user_id=? AND d.session_id=? AND d.transport='desktop' AND s.expires_at>?
           AND a.disabled_at IS NULL AND p.finished=0 AND p.available_at<=? AND p.expires_at>?
         ORDER BY d.id",
    )
    .bind(user)
    .bind(session)
    .bind(at)
    .bind(at)
    .bind(at)
    .fetch_all(&store.server)
    .await?)
}

pub(crate) async fn record_presence(
    store: &Store,
    user: i64,
    session: &str,
    connection: &str,
    id: &str,
    active: bool,
) -> anyhow::Result<()> {
    if active {
        let at = auth::now();
        sqlx::query(
            "INSERT INTO push_presence (device_id,connection_id,active_until)
             SELECT d.id,?,? FROM push_devices d JOIN sessions s ON s.id=d.session_id
             JOIN users a ON a.id=d.user_id
             WHERE d.id=? AND d.user_id=? AND d.session_id=? AND s.expires_at>? AND a.disabled_at IS NULL
             ON CONFLICT(device_id,connection_id) DO UPDATE SET active_until=excluded.active_until"
        ).bind(connection).bind(at + 45_000).bind(id).bind(user).bind(session).bind(at)
            .execute(&store.server).await?;
    } else {
        sqlx::query(
            "DELETE FROM push_presence WHERE device_id=? AND connection_id=? AND
             EXISTS(SELECT 1 FROM push_devices WHERE id=? AND user_id=? AND session_id=?)",
        )
        .bind(id)
        .bind(connection)
        .bind(id)
        .bind(user)
        .bind(session)
        .execute(&store.server)
        .await?;
    }
    Ok(())
}

async fn claim_background(db: &SqlitePool, at: i64, lease: &str) -> sqlx::Result<Vec<Pending>> {
    sqlx::query_as(
        "WITH due AS MATERIALIZED (
            SELECT p.device_id,p.notice_id FROM push_deliveries p JOIN push_devices d ON (d.id,d.user_id)=(p.device_id,p.user_id)
            JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
            JOIN users a ON a.id=d.user_id
            WHERE d.transport<>'desktop' AND p.finished=0 AND p.send_started_at IS NULL
              AND s.expires_at>? AND a.disabled_at IS NULL
              AND p.available_at<=? AND p.expires_at>? AND (p.lease_until IS NULL OR p.lease_until<=?)
            ORDER BY p.available_at,p.notice_id,p.device_id LIMIT ?
         )
         UPDATE push_deliveries SET lease_token=?,lease_until=?,attempts=attempts+1
         WHERE (device_id,notice_id) IN (SELECT device_id,notice_id FROM due)
         RETURNING device_id,user_id,notice_id,message_id,expires_at,attempts,retry_generation,notice"
    ).bind(at).bind(at).bind(at).bind(at).bind(BACKGROUND_BATCH).bind(lease).bind(at + LEASE_MS)
        .fetch_all(db).await
}

async fn finish(
    db: &SqlitePool,
    item: &Pending,
    lease: &str,
    result: Option<(&Device, Result<(), Failure>)>,
) -> anyhow::Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let at = auth::now();
    let delay = 15_000 * (1_i64 << (item.attempts - 1).clamp(0, 8));
    let retry = result.is_some_and(|(_, result)| result.is_err_and(Failure::retry))
        && at + delay < item.expires_at;
    if let Some((_, Err(failure))) = result {
        // The push service's answer stays out: the message is fixed text and a status.
        tracing::warn!(
            user_id = item.user_id,
            attempt = item.attempts,
            retry,
            failure = %failure.message(),
            "Push delivery failed"
        );
    }
    let changed = sqlx::query(
        "UPDATE push_deliveries SET finished=?,available_at=?,lease_token=NULL,lease_until=NULL,
            send_started_at=NULL,retry_generation=?
         WHERE device_id=? AND user_id=? AND notice_id=? AND lease_token=? AND finished=0",
    )
    .bind(!retry)
    .bind(at + delay)
    .bind(item.retry_generation.as_deref().filter(|_| retry))
    .bind(&item.device_id)
    .bind(item.user_id)
    .bind(&item.notice_id)
    .bind(lease)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() != 0 {
        let outcome = match result.map(|(_, result)| result) {
            _ if retry => Outcome::Deferred,
            Some(Ok(())) => Outcome::Accepted,
            Some(Err(Failure::Expired)) => Outcome::SubscriptionExpired,
            Some(Err(error)) if error.rejected() => Outcome::Rejected,
            Some(Err(error)) if error.uncertain() => Outcome::Uncertain,
            Some(Err(_)) => Outcome::Unavailable,
            None if item.expires_at <= at => Outcome::Expired,
            None => Outcome::Suppressed,
        };
        record_outcome(
            &mut tx,
            item,
            outcome,
            at,
            result.map(|(device, _)| device.generation.as_str()),
        )
        .await?;
        if let Some((device, result)) = result {
            update_device(&mut tx, device, result).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn deliver(
    store: &Store,
    sender: &impl Sender,
    item: &Pending,
    lease: &str,
) -> anyhow::Result<()> {
    let mut conn = store.server.acquire().await?;
    let current = device(&mut conn, item.user_id, &item.device_id).await?;
    drop(conn);
    if let Some(device) = current
        && item
            .retry_generation
            .as_ref()
            .is_none_or(|generation| *generation == device.generation)
        && let Some(mailbox) = store.existing_mailbox(device.user_id).await?
        && let Some(notice) = payload(&mailbox.db, &device, item, false).await?
    {
        let at = auth::now();
        let can_send: Option<bool> = sqlx::query_scalar(
            "UPDATE push_deliveries AS p SET send_started_at=(
                 SELECT ? FROM push_devices d WHERE (d.id,d.user_id)=(p.device_id,p.user_id)
                 AND (d.always_notify OR NOT EXISTS(
                     SELECT 1 FROM push_presence WHERE device_id=d.id AND active_until>?
                 ))
             )
             WHERE p.device_id=? AND p.user_id=? AND p.notice_id=? AND p.lease_token=?
               AND p.finished=0 AND p.send_started_at IS NULL AND p.lease_until>? AND p.expires_at>?
               AND EXISTS(SELECT 1 FROM push_devices d
                   JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
                   JOIN users a ON a.id=d.user_id
                   WHERE (d.id,d.user_id,d.generation)=(p.device_id,p.user_id,?)
                     AND s.expires_at>? AND a.disabled_at IS NULL)
             RETURNING send_started_at IS NOT NULL",
        )
        .bind(at)
        .bind(at)
        .bind(&item.device_id)
        .bind(item.user_id)
        .bind(&item.notice_id)
        .bind(lease)
        .bind(at)
        .bind(at)
        .bind(&device.generation)
        .bind(at)
        .fetch_optional(&store.server)
        .await?;
        if let Some(can_send) = can_send {
            if can_send {
                let result = sender.send(store, &device, &notice).await;
                return finish(&store.server, item, lease, Some((&device, result))).await;
            }
            return finish(&store.server, item, lease, None).await;
        }
        // A re-registration can change preferences or credentials while resolving the mail.
        // Reclaim with the new device state on the next pass.
        sqlx::query(
            "UPDATE push_deliveries SET lease_token=NULL,lease_until=NULL
                         WHERE device_id=? AND user_id=? AND notice_id=? AND lease_token=?
                           AND send_started_at IS NULL",
        )
        .bind(&item.device_id)
        .bind(item.user_id)
        .bind(&item.notice_id)
        .bind(lease)
        .execute(&store.server)
        .await?;
        return Ok(());
    }
    finish(&store.server, item, lease, None).await
}

pub(crate) async fn process(store: &Store) -> anyhow::Result<usize> {
    process_with(store, &Providers).await
}

#[derive(FromRow)]
struct ExpiredDelivery {
    #[sqlx(flatten)]
    pending: Pending,
    started: bool,
}

async fn expire_deliveries(db: &SqlitePool, at: i64) -> sqlx::Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let expired: Vec<ExpiredDelivery> = sqlx::query_as(
        "WITH expired AS MATERIALIZED (
            SELECT device_id,notice_id FROM push_deliveries WHERE finished=0 AND (
                (send_started_at IS NULL AND expires_at<=?) OR
                (send_started_at IS NOT NULL AND lease_until<=?)
            ) ORDER BY expires_at LIMIT 200
         )
         UPDATE push_deliveries SET finished=1,lease_token=NULL,lease_until=NULL
         WHERE (device_id,notice_id) IN (SELECT device_id,notice_id FROM expired)
         RETURNING device_id,user_id,notice_id,message_id,expires_at,attempts,retry_generation,notice,
                   send_started_at IS NOT NULL AS started",
    )
    .bind(at)
    .bind(at)
    .fetch_all(&mut *tx)
    .await?;
    for delivery in expired {
        let outcome = if delivery.started {
            Outcome::Uncertain
        } else {
            Outcome::Expired
        };
        record_outcome(&mut tx, &delivery.pending, outcome, at, None).await?;
    }
    sqlx::query("DELETE FROM push_deliveries WHERE expires_at<=? AND finished=1")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM push_outcomes WHERE recorded_at<=?")
        .bind(at - OUTCOME_WINDOW_MS)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

async fn publish_activity(store: &Store) -> anyhow::Result<()> {
    let dirty: Vec<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT id,activity_stamp FROM users WHERE activity_stamp IS NOT NULL AND purge_requested_at IS NULL ORDER BY id LIMIT 100")
            .fetch_all(&store.server)
            .await?;
    // Keep failed publications pending and continue with other tenants.
    let mut failed = false;
    for (user, stamp) in dirty {
        let result = async {
            if let Some(mailbox) = store.existing_mailbox(user).await? {
                crate::live::publish(&mailbox.db, crate::live::Topic::Activity).await?;
            }
            sqlx::query("UPDATE users SET activity_stamp=NULL WHERE id=? AND activity_stamp=?")
                .bind(user)
                .bind(stamp)
                .execute(&store.server)
                .await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        failed |= result.is_err();
    }
    anyhow::ensure!(!failed, "Could not publish push Activity changes");
    Ok(())
}

/// Convert the notify queue of each active user into deliveries. A failure for one mailbox
/// leaves its work pending and allows the remaining users to proceed.
pub(crate) async fn schedule(store: &Store) -> anyhow::Result<()> {
    let users = crate::imap::active_users(store).await?;
    let mut error = None;
    for user in users {
        let result = async {
            if let Some(mailbox) = store.existing_mailbox(user).await? {
                fan_out(store, user, &mailbox.db, auth::now()).await?;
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

pub(super) async fn process_with(store: &Store, sender: &impl Sender) -> anyhow::Result<usize> {
    let at = auth::now();
    expire_deliveries(&store.server, at).await?;
    sqlx::query("DELETE FROM push_presence WHERE active_until<=?")
        .bind(at)
        .execute(&store.server)
        .await?;
    let mut error = None;
    let lease = Uuid::new_v4().to_string();
    let pending = claim_background(&store.server, auth::now(), &lease).await?;
    if let Err(failure) = publish_activity(store).await {
        error = Some(failure);
    }
    let processed = pending.len();
    let work = stream::iter(
        pending
            .iter()
            .map(|item| deliver(store, sender, item, &lease)),
    )
    .buffer_unordered(4);
    tokio::pin!(work);
    while let Some(result) = work.next().await {
        if let Err(failure) = result {
            error = Some(failure);
        }
    }
    if let Err(failure) = publish_activity(store).await {
        error = Some(failure);
    }
    match error {
        Some(_) => anyhow::bail!("Processing notification work failed"),
        None => Ok(processed),
    }
}
