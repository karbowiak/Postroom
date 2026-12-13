use anyhow::{Context, Result, ensure};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, Sqlite, SqlitePool, Transaction, types::Json};
use uuid::Uuid;

use crate::api::ApiError;

use super::{
    JOURNAL_LIFETIME, MailActionChange, MailActionFailure, MailActionFailureStatus,
    MailActionHistoryItem, MailActionLocation, MailActionRequest, MailActionResult,
    MailActionState, transfer,
};

const INTERRUPTED: &str = "The action stopped before this message was changed.";
const NOT_APPLIED: &str = "The mail server did not take this change.";
const LEFT_FOLDER: &str = "The message left its folder, but where it went could not be confirmed.";
const UNCONFIRMED: &str =
    "The action stopped without confirming the remote change. Synchronize and review the message.";

#[derive(FromRow, Deserialize, Serialize)]
pub(super) struct Source {
    pub placement_id: i64,
    pub message_id: i64,
    pub service_id: i64,
    pub generation: i64,
    pub folder_id: i64,
    pub uid_validity: u32,
    pub uid: u32,
    pub name: String,
    pub wire_name: String,
    pub revision: i64,
    pub flags: Json<Vec<String>>,
    pub flagged: bool,
}

impl Source {
    pub fn place(&self, flags: Vec<String>) -> MailActionLocation {
        MailActionLocation {
            mail_account_id: self.service_id,
            folder_id: self.folder_id,
            folder: self.name.clone(),
            uid_validity: self.uid_validity,
            uid: self.uid,
            flags,
        }
    }
}

#[derive(Clone, Debug, Eq, FromRow, Deserialize, PartialEq, Serialize)]
pub(super) struct Destination {
    pub id: i64,
    pub uid_validity: u32,
    pub name: String,
    pub wire_name: String,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Plan {
    pub source: Source,
    pub target: Option<Destination>,
    pub review: Option<Review>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transfer: Option<transfer::Plan>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(super) enum Review {
    Undo,
    Triage(super::triage::TagFilter),
}

pub(super) enum Intent<'a> {
    Direct(&'a MailActionRequest),
    Undo(&'a MailActionRequest, &'a str),
    Triage(&'a MailActionRequest),
    Flags(&'a super::flags::MailFlagsChange),
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum AccountScope {
    Source,
    Destination,
}

impl Plan {
    pub fn move_target(&self) -> Option<&Destination> {
        self.target
            .as_ref()
            .filter(|target| target.id != self.source.folder_id)
    }
}

pub(super) enum Reservation {
    Existing(String),
    New { id: String, plans: Vec<Plan> },
}

pub(super) fn conflict(message: &'static str) -> ApiError {
    ApiError(StatusCode::CONFLICT, message.into())
}

pub(super) async fn reserve(
    db: &SqlitePool,
    input: &MailActionRequest,
    scope: AccountScope,
) -> Result<Reservation, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    if let Some((id, Json(original), undo_of, triage)) =
        action_by_request(&mut tx, &input.request_id)
            .await
            .map_err(ApiError::internal)?
    {
        if input != &original
            || undo_of.is_some()
            || triage
            || scope == AccountScope::Source
                && transfer::exists(&mut tx, &id)
                    .await
                    .map_err(ApiError::internal)?
        {
            return Err(conflict(
                "This request ID belongs to a different mail action.",
            ));
        }
        return Ok(Reservation::Existing(id));
    }

    if request_taken(&mut tx, &input.request_id).await? {
        return Err(conflict("This request ID belongs to another operation."));
    }
    let mut plans = Vec::with_capacity(input.message_ids.len());
    for &placement_id in &input.message_ids {
        let source = source(&mut tx, placement_id)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| {
                ApiError(
                    StatusCode::NOT_FOUND,
                    "A selected message no longer exists. Refresh the list.".into(),
                )
            })?;

        let (target, transfer) = match input.mail_account_id {
            Some(id) if id != source.service_id => {
                if scope != AccountScope::Destination || input.action != super::MailActionKind::Move
                {
                    return Err(conflict(
                        "The selected message belongs to a different mail account.",
                    ));
                }
                (None, Some(transfer::plan(&mut tx, &source, input).await?))
            }
            _ => (destination(&mut tx, &source, input).await?, None),
        };
        let moving = transfer.is_some()
            || target
                .as_ref()
                .is_some_and(|target| target.id != source.folder_id);
        if blocked(&mut tx, &source, moving, false)
            .await
            .map_err(ApiError::internal)?
        {
            return Err(conflict(
                "A previous action on the message is running or needs review.",
            ));
        }
        plans.push(Plan {
            source,
            target,
            review: None,
            transfer,
        });
    }

    let id = insert_action(&mut tx, Intent::Direct(input), &plans, &[])
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Reservation::New { id, plans })
}

// Read system flags and keywords in the same canonical order as UID FETCH.
macro_rules! select_source {
    ($rest:expr) => {
        concat!(
            "SELECT p.id AS placement_id,p.message_id,f.account_id AS service_id,s.generation,
         p.folder_id,p.uid,p.uid_validity,f.name,f.path AS wire_name,p.revision,p.flagged,
         (SELECT json_group_array(value ORDER BY value) FROM (
             SELECT value FROM json_each(p.keywords)
             UNION SELECT '$Junk' WHERE p.junk
             UNION SELECT char(92)||'Seen' WHERE p.seen
             UNION SELECT char(92)||'Answered' WHERE p.answered
             UNION SELECT char(92)||'Draft' WHERE p.draft
             UNION SELECT char(92)||'Flagged' WHERE p.flagged
             UNION SELECT char(92)||'Deleted' WHERE p.deleted
         )) AS flags
         FROM placements p
         JOIN messages m ON m.id=p.message_id
         JOIN folders f ON (f.id,f.uid_validity)=(p.folder_id,p.uid_validity)
         JOIN accounts s ON s.id=f.account_id AND s.type='mail'
         WHERE f.selectable=1 AND ",
            $rest
        )
    };
}
pub(super) use select_source;

pub(super) async fn source(
    tx: &mut Transaction<'_, Sqlite>,
    placement: i64,
) -> Result<Option<Source>> {
    Ok(sqlx::query_as(select_source!("p.id=?"))
        .bind(placement)
        .fetch_optional(&mut **tx)
        .await?)
}

pub(super) async fn blocked(
    tx: &mut Transaction<'_, Sqlite>,
    source: &Source,
    moving: bool,
    reviewed: bool,
) -> Result<bool> {
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM action_items i JOIN actions a ON a.id=i.action_id
         WHERE i.placement_id=? AND i.state IN ('pending','writing','uncertain')
           AND (i.state IN ('pending','writing') OR
             ((? OR (? AND json_extract(a.payload,'$.action') IN ('move','archive','trash','junk','not-junk')))
              AND (i.account_id,i.folder_id,i.uid_validity,i.uid)=(?,?,?,?))))",
    )
    .bind(source.placement_id)
    .bind(reviewed)
    .bind(moving)
    .bind(source.service_id)
    .bind(source.folder_id)
    .bind(source.uid_validity)
    .bind(source.uid)
    .fetch_one(&mut **tx)
    .await?;
    Ok(active || (moving || reviewed) && transfer::blocks(tx, source).await?)
}

type ActionByRequest = (String, Json<MailActionRequest>, Option<String>, bool);

pub(super) async fn action_by_request(
    tx: &mut Transaction<'_, Sqlite>,
    request_id: &str,
) -> Result<Option<ActionByRequest>> {
    Ok(sqlx::query_as("SELECT id,payload,undo_of,type='triage-batch' FROM actions WHERE request_id=? AND type IN ('message','transfer','triage-batch')")
        .bind(request_id).fetch_optional(&mut **tx).await?)
}

pub(super) async fn request_taken(
    tx: &mut Transaction<'_, Sqlite>,
    key: &str,
) -> Result<bool, ApiError> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM actions WHERE request_id=?)")
        .bind(key)
        .fetch_one(&mut **tx)
        .await
        .map_err(ApiError::internal)
}

pub(super) async fn insert_action(
    tx: &mut Transaction<'_, Sqlite>,
    intent: Intent<'_>,
    plans: &[Plan],
    skipped: &[Plan],
) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    let (key, payload, kind, undo_of) = match intent {
        Intent::Flags(flags) => (id.as_str(), serde_json::to_string(flags)?, "flags", None),
        Intent::Triage(input) => (
            input.request_id.as_str(),
            serde_json::to_string(input)?,
            "triage-batch",
            None,
        ),
        Intent::Direct(input) | Intent::Undo(input, _) => {
            let undo_of = if let Intent::Undo(_, original) = intent {
                Some(original)
            } else {
                None
            };
            let kind = if plans.iter().any(|plan| plan.transfer.is_some()) {
                "transfer"
            } else {
                "message"
            };
            (
                input.request_id.as_str(),
                serde_json::to_string(input)?,
                kind,
                undo_of,
            )
        }
    };
    sqlx::query(
        "INSERT INTO actions(id,request_id,payload,created_at,expires_at,undo_of,type)
         VALUES(?,?,?,unixepoch(),unixepoch()+?,?,?)",
    )
    .bind(&id)
    .bind(key)
    .bind(payload)
    .bind(JOURNAL_LIFETIME)
    .bind(undo_of)
    .bind(kind)
    .execute(&mut **tx)
    .await?;
    for (position, plan) in plans.iter().chain(skipped).enumerate() {
        let source = &plan.source;
        let skipped = position >= plans.len();
        sqlx::query(
            "INSERT INTO action_items(action_id,position,placement_id,message_id,account_id,folder_id,uid_validity,uid,state,
               account_generation,source_path,revision,error)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&id).bind(position as i64).bind(source.placement_id).bind(source.message_id).bind(source.service_id)
        .bind(source.folder_id).bind(source.uid_validity).bind(source.uid)
        .bind(if skipped { "skipped" } else { "pending" })
        .bind(source.generation).bind(&source.wire_name).bind(source.revision)
        .bind(skipped.then_some(super::STALE_REVIEW))
        .execute(&mut **tx).await?;
        if !skipped && let Some(transfer) = &plan.transfer {
            transfer::insert(tx, &id, source.placement_id, transfer).await?;
        }
    }
    Ok(id)
}

pub(super) async fn destination(
    tx: &mut Transaction<'_, Sqlite>,
    source: &Source,
    input: &MailActionRequest,
) -> Result<Option<Destination>, ApiError> {
    if input.action.flag().is_some() {
        return Ok(None);
    }
    let role = input.action.role();
    let path = input.folder.as_ref();
    let rows: Vec<Destination> = sqlx::query_as(
        "SELECT id, uid_validity, name, path AS wire_name FROM folders
         WHERE account_id=? AND selectable=1 AND uid_validity IS NOT NULL AND
           ((? IS NOT NULL AND (name=? OR path=?)) OR (? IS NULL AND coalesce(role_override,role)=?))
         LIMIT 2",
    )
    .bind(source.service_id)
    .bind(path)
    .bind(path)
    .bind(path)
    .bind(path)
    .bind(role)
    .fetch_all(&mut **tx)
    .await
    .map_err(ApiError::internal)?;
    if rows.len() != 1 {
        return Err(conflict(
            "Choose an existing synchronized destination folder for this mail account.",
        ));
    }
    Ok(rows.into_iter().next())
}

pub(super) async fn current(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    plan: &Plan,
    phase: &'static str,
) -> Result<bool> {
    let source = &plan.source;
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM placements p
         JOIN folders f ON (f.id,f.uid_validity)=(p.folder_id,p.uid_validity)
         JOIN accounts s ON s.id=f.account_id
         JOIN action_items i ON (i.placement_id,i.message_id,i.revision)=(p.id,p.message_id,p.revision)
         JOIN actions a ON a.id=i.action_id
         WHERE p.id=? AND f.account_id=? AND s.generation=? AND f.id=? AND f.selectable=1
           AND p.uid_validity=? AND p.uid=? AND f.path=? AND a.id=? AND i.state=?
           AND a.finished_at IS NULL AND a.expires_at>unixepoch() AND p.revision=?)",
    )
    .bind(source.placement_id).bind(source.service_id).bind(source.generation).bind(source.folder_id)
    .bind(source.uid_validity).bind(source.uid).bind(&source.wire_name).bind(id).bind(phase)
    .bind(source.revision)
    .fetch_one(&mut **tx).await?;
    if !current {
        return Ok(false);
    }
    if let Some(transfer) = &plan.transfer {
        return transfer.current(tx).await;
    }
    if let Some(target) = &plan.target {
        let target_current: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE id=? AND account_id=? AND path=?
              AND selectable=1 AND uid_validity=? AND name=?)",
        )
        .bind(target.id)
        .bind(source.service_id)
        .bind(&target.wire_name)
        .bind(target.uid_validity)
        .bind(&target.name)
        .fetch_one(&mut **tx)
        .await?;
        if !target_current {
            return Ok(false);
        }
        if let Some(Review::Triage(tags)) = plan.review {
            return Ok(archive_current(tx, source.service_id, target.id).await?
                && super::triage::eligible(tx, source.placement_id, tags).await?);
        }
    }
    Ok(true)
}

pub(super) async fn review_current(db: &SqlitePool, id: &str, plan: &Plan) -> Result<bool> {
    let mut tx = db.begin().await?;
    current(&mut tx, id, plan, "pending").await
}

pub(super) async fn archive_current(
    tx: &mut Transaction<'_, Sqlite>,
    service_id: i64,
    target: i64,
) -> Result<bool> {
    let matches: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM folders WHERE account_id=? AND selectable=1 AND uid_validity IS NOT NULL AND coalesce(role_override,role)='archive' LIMIT 2",
    )
    .bind(service_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(matches == [target])
}

pub(super) async fn mark_writing(
    db: &SqlitePool,
    id: &str,
    plan: &Plan,
    before: &MailActionLocation,
) -> Result<bool> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let marked = mark_writing_tx(&mut tx, id, plan, before).await?;
    tx.commit().await?;
    Ok(marked)
}

pub(super) async fn mark_writing_tx(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    plan: &Plan,
    before: &MailActionLocation,
) -> Result<bool> {
    if !current(tx, id, plan, "pending").await? {
        return Ok(false);
    }
    let changed = sqlx::query(
        "UPDATE action_items SET state='writing',before=? WHERE action_id=? AND placement_id=?",
    )
    .bind(Json(before))
    .bind(id)
    .bind(plan.source.placement_id)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    ensure!(changed == 1, "mail action item disappeared");
    Ok(true)
}

pub(super) async fn save_change(
    db: &SqlitePool,
    id: &str,
    plan: &Plan,
    before: &MailActionLocation,
    after: &MailActionLocation,
    writing: bool,
) -> Result<bool> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let phase = if writing { "writing" } else { "pending" };
    if !current(&mut tx, id, plan, phase).await? {
        return Ok(false);
    }
    if after.folder_id != before.folder_id {
        let collision: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM placements WHERE folder_id=? AND uid_validity=? AND uid=?)",
        )
        .bind(after.folder_id).bind(after.uid_validity).bind(after.uid)
        .fetch_one(&mut *tx).await?;
        if collision {
            return Ok(false);
        }
        sqlx::query(
            "UPDATE folders SET message_count=CASE WHEN id=? THEN message_count+1 ELSE max(0,message_count-1) END
             WHERE id IN (?,?)",
        )
        .bind(after.folder_id).bind(after.folder_id).bind(before.folder_id)
        .execute(&mut *tx).await?;
    }

    store_change(&mut tx, id, plan, before, after).await?;
    tx.commit().await?;
    Ok(true)
}

/// A cross-account transfer leaves a second, verified copy in Trash. Both
/// placements share the message's content, tags, highlights and embeddings.
pub(super) async fn write_placement(
    tx: &mut Transaction<'_, Sqlite>,
    place: &MailActionLocation,
    source: &Source,
    additional: bool,
) -> Result<i64> {
    let has = |name: &str| place.flags.iter().any(|flag| flag == name);
    let keywords = place
        .flags
        .iter()
        .filter(|flag| {
            !matches!(
                flag.as_str(),
                "\\Seen"
                    | "\\Flagged"
                    | "\\Answered"
                    | "\\Deleted"
                    | "\\Draft"
                    | "\\Recent"
                    | "$Junk"
            )
        })
        .collect::<Vec<_>>();
    let statement = if additional {
        "INSERT INTO placements(folder_id,uid_validity,uid,seen,flagged,answered,deleted,draft,junk,keywords,message_id,sent_at)
         SELECT ?,?,?,?,?,?,?,?,?,?,message_id,sent_at FROM placements WHERE id=? RETURNING id"
    } else {
        "UPDATE placements SET folder_id=?,uid_validity=?,uid=?,seen=?,flagged=?,answered=?,deleted=?,draft=?,junk=?,keywords=?
         WHERE id=? AND revision=? RETURNING id"
    };
    let mut query = sqlx::query_scalar(statement)
        .bind(place.folder_id)
        .bind(place.uid_validity)
        .bind(place.uid)
        .bind(has("\\Seen"))
        .bind(has("\\Flagged"))
        .bind(has("\\Answered"))
        .bind(has("\\Deleted"))
        .bind(has("\\Draft"))
        .bind(has("$Junk"))
        .bind(Json(keywords))
        .bind(source.placement_id);
    if !additional {
        query = query.bind(source.revision);
    }
    let placement = query.fetch_one(&mut **tx).await?;
    // A copy moved into the Inbox (Move to Inbox, an undone Archive) gets its tags and highlights now.
    crate::search_ai::queue::queue_inbox(tx, source.message_id, place.folder_id).await?;
    Ok(placement)
}

pub(super) async fn store_change(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    plan: &Plan,
    before: &MailActionLocation,
    after: &MailActionLocation,
) -> Result<()> {
    write_placement(tx, after, &plan.source, false).await?;
    crate::live::publish(&mut **tx, crate::live::Topic::Mail).await?;
    sqlx::query(
        "UPDATE action_items SET state='done',before=?,after=?,
           after_revision=(SELECT revision FROM placements WHERE id=?)
         WHERE action_id=? AND placement_id=?",
    )
    .bind(Json(before))
    .bind(Json(after))
    .bind(plan.source.placement_id)
    .bind(id)
    .bind(plan.source.placement_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn fail_group(db: &SqlitePool, id: &str, service: i64, error: &str) -> Result<()> {
    sqlx::query(
        "UPDATE action_items AS i SET state='failed',error=?
        WHERE action_id=? AND account_id=? AND state='pending' AND detail IS NULL",
    )
    .bind(error)
    .bind(id)
    .bind(service)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn fail_item(db: &SqlitePool, id: &str, message: i64, error: &str) -> Result<()> {
    set_failure(db, id, message, error, "pending", "failed").await
}

pub(super) async fn skip_item(db: &SqlitePool, id: &str, message: i64, error: &str) -> Result<()> {
    sqlx::query("UPDATE action_items SET state='skipped',error=? WHERE action_id=? AND placement_id=? AND state='pending'")
        .bind(error).bind(id).bind(message).execute(db).await?;
    Ok(())
}

pub(super) async fn reject_write(
    db: &SqlitePool,
    id: &str,
    message: i64,
    error: &str,
) -> Result<()> {
    set_failure(db, id, message, error, "writing", "failed").await
}

pub(super) async fn uncertain_item(
    db: &SqlitePool,
    id: &str,
    message: i64,
    error: &str,
) -> Result<()> {
    set_failure(db, id, message, error, "writing", "uncertain").await
}

async fn set_failure(
    db: &SqlitePool,
    id: &str,
    message: i64,
    error: &str,
    prior: &str,
    next: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE action_items SET state=?,error=? WHERE action_id=? AND placement_id=? AND state=?",
    )
    .bind(next)
    .bind(error)
    .bind(id)
    .bind(message)
    .bind(prior)
    .execute(db)
    .await?;
    Ok(())
}

pub(super) async fn finish(db: &SqlitePool, id: &str) -> Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    finalize(&mut tx, Some(id)).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn expire(db: &SqlitePool) -> Result<()> {
    let expired: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM actions WHERE type IN ('message','transfer','triage-batch','flags') AND finished_at IS NULL AND expires_at <= unixepoch())",
    )
    .fetch_one(db).await?;
    if expired {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        finalize(&mut tx, None).await?;
        tx.commit().await?;
    }
    Ok(())
}

async fn finalize(tx: &mut Transaction<'_, Sqlite>, id: Option<&str>) -> Result<()> {
    // Both statements select the same cutoff, even if a clock tick falls between them.
    let now: i64 = sqlx::query_scalar("SELECT unixepoch()")
        .fetch_one(&mut **tx)
        .await?;
    sqlx::query(
        "UPDATE action_items
         SET state=CASE state WHEN 'writing' THEN 'uncertain' ELSE 'failed' END,
             error=CASE state WHEN 'writing' THEN ? ELSE ? END
         WHERE state IN ('pending','writing') AND action_id IN (
           SELECT id FROM actions WHERE type IN ('message','transfer','triage-batch','flags') AND finished_at IS NULL
             AND ((? IS NOT NULL AND id=?) OR (? IS NULL AND expires_at <= ?))
         )",
    )
    .bind(UNCONFIRMED)
    .bind(INTERRUPTED)
    .bind(id)
    .bind(id)
    .bind(id)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE actions AS a SET finished_at=?,
         error=(SELECT error FROM action_items WHERE action_id=a.id AND error IS NOT NULL ORDER BY position LIMIT 1),
         state=CASE
           WHEN EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state='uncertain') THEN 'uncertain'
           WHEN NOT EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state='done') THEN 'failed'
           WHEN EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state<>'done') THEN 'partial'
           ELSE 'done' END
         WHERE type IN ('message','transfer','triage-batch','flags') AND finished_at IS NULL
         AND ((? IS NOT NULL AND id=?) OR (? IS NULL AND expires_at <= ?))",
    )
    .bind(now)
    .bind(id)
    .bind(id)
    .bind(id)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// After a complete sync of `account`, settles its interrupted writes. The index now shows where
/// each message is: a move whose source copy is still in place did not happen, and one whose copy
/// left its folder did, to where another copy of the message now is; a flag change happened when the
/// message carries the flags as asked. Settled items stop holding later actions on the message.
/// Transfers settle through their own state.
pub(crate) async fn settle_uncertain(db: &SqlitePool, account: i64) -> Result<u64> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let actions: Vec<String> = sqlx::query_scalar(
        r"UPDATE action_items AS i
         SET state=CASE WHEN s.applied AND s.place IS NOT NULL THEN 'done' ELSE 'failed' END,
             after=CASE WHEN s.applied THEN s.place ELSE i.after END,
             error=CASE WHEN NOT s.applied THEN ? WHEN s.place IS NULL THEN ? END
         FROM (
           SELECT u.action_id,u.position,m.moving,CASE
             WHEN a.type='flags' THEN p.id IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM json_each(a.payload,'$.flags') f WHERE json_extract(a.payload,'$.add') <> CASE lower(f.value)
                 WHEN char(92)||'seen' THEN p.seen WHEN char(92)||'flagged' THEN p.flagged
                 WHEN char(92)||'answered' THEN p.answered WHEN char(92)||'draft' THEN p.draft
                 WHEN char(92)||'deleted' THEN p.deleted WHEN '$junk' THEN p.junk
                 ELSE EXISTS(SELECT 1 FROM json_each(p.keywords) k WHERE k.value=f.value COLLATE NOCASE) END)
             WHEN m.moving THEN p.id IS NULL
             WHEN json_extract(a.payload,'$.action')='read' THEN coalesce(p.seen,0)=1
             WHEN json_extract(a.payload,'$.action')='unread' THEN coalesce(p.seen,1)=0
             WHEN json_extract(a.payload,'$.action')='flag' THEN coalesce(p.flagged,0)=1
             WHEN json_extract(a.payload,'$.action')='unflag' THEN coalesce(p.flagged,1)=0
             ELSE 0 END AS applied,
           CASE WHEN m.moving THEN (
               SELECT json_object('mailAccountId',g.account_id,'folderId',q.folder_id,'folder',g.name,'uidValidity',q.uid_validity,'uid',q.uid,'flags',json((SELECT json_group_array(value ORDER BY value) FROM (SELECT value FROM json_each(q.keywords) UNION SELECT '$Junk' WHERE q.junk UNION SELECT char(92)||'Seen' WHERE q.seen UNION SELECT char(92)||'Answered' WHERE q.answered UNION SELECT char(92)||'Draft' WHERE q.draft UNION SELECT char(92)||'Flagged' WHERE q.flagged UNION SELECT char(92)||'Deleted' WHERE q.deleted)))) FROM placements q JOIN folders g ON (g.id,g.uid_validity)=(q.folder_id,q.uid_validity)
               WHERE q.message_id=u.message_id AND g.account_id=u.account_id AND q.id<>u.placement_id
               ORDER BY q.id DESC LIMIT 1)
             ELSE (SELECT json_object('mailAccountId',g.account_id,'folderId',p.folder_id,'folder',g.name,'uidValidity',p.uid_validity,'uid',p.uid,'flags',json((SELECT json_group_array(value ORDER BY value) FROM (SELECT value FROM json_each(p.keywords) UNION SELECT '$Junk' WHERE p.junk UNION SELECT char(92)||'Seen' WHERE p.seen UNION SELECT char(92)||'Answered' WHERE p.answered UNION SELECT char(92)||'Draft' WHERE p.draft UNION SELECT char(92)||'Flagged' WHERE p.flagged UNION SELECT char(92)||'Deleted' WHERE p.deleted)))) FROM folders g WHERE (g.id,g.uid_validity)=(p.folder_id,p.uid_validity))
           END AS place
           FROM action_items u
           JOIN actions a ON a.id=u.action_id AND a.finished_at IS NOT NULL
           JOIN (SELECT 1 AS moving UNION SELECT 0) m
             ON m.moving=(a.type<>'flags' AND json_extract(a.payload,'$.action') IN ('move','archive','trash','junk','not-junk'))
           LEFT JOIN placements p ON (p.folder_id,p.uid_validity,p.uid)=(u.folder_id,u.uid_validity,u.uid)
           WHERE u.state='uncertain' AND u.detail IS NULL AND u.account_id=?
         ) AS s
         WHERE (i.action_id,i.position)=(s.action_id,s.position)
         RETURNING action_id",
    )
    .bind(NOT_APPLIED)
    .bind(LEFT_FOLDER)
    .bind(account)
    .fetch_all(&mut *tx)
    .await?;
    for action in actions.iter().collect::<std::collections::BTreeSet<_>>() {
        sqlx::query(
            "UPDATE actions AS a SET
             error=(SELECT error FROM action_items WHERE action_id=a.id AND error IS NOT NULL ORDER BY position LIMIT 1),
             state=CASE
               WHEN EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state='uncertain') THEN 'uncertain'
               WHEN NOT EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state='done') THEN 'failed'
               WHEN EXISTS(SELECT 1 FROM action_items WHERE action_id=a.id AND state<>'done') THEN 'partial'
               ELSE 'done' END
             WHERE id=?",
        )
        .bind(action)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(actions.len() as u64)
}

pub(super) async fn reconciliation_accounts(db: &SqlitePool, id: &str) -> Result<Vec<i64>> {
    Ok(sqlx::query_scalar(
        "SELECT account_id FROM action_items WHERE action_id=? AND (state='uncertain' OR (detail IS NOT NULL AND state='done'))
         UNION SELECT json_extract(detail,'$.plan.destination.service_id') FROM action_items
          WHERE action_id=? AND detail IS NOT NULL AND state IN ('done','uncertain')",
    ).bind(id).bind(id)
    .fetch_all(db)
    .await?)
}

#[derive(FromRow)]
struct Item {
    placement_id: i64,
    state: String,
    before: Option<Json<MailActionLocation>>,
    after: Option<Json<MailActionLocation>>,
    error: Option<String>,
}

#[derive(FromRow)]
struct Outcome {
    request_id: String,
    state: MailActionState,
    undo_of: Option<String>,
    undone_by: Option<String>,
}

pub(super) async fn result(db: &SqlitePool, id: &str) -> Result<Option<MailActionResult>> {
    let mut tx = db.begin().await?;
    let action: Option<Outcome> =
        sqlx::query_as("SELECT a.request_id,a.state,a.undo_of,
            (SELECT u.id FROM actions u WHERE u.undo_of=a.id AND u.finished_at IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM action_items i WHERE i.action_id=u.id AND i.state<>'done')) AS undone_by
            FROM actions a WHERE a.id=? AND type IN ('message','transfer','triage-batch','flags')")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(Outcome {
        request_id,
        state,
        undo_of,
        undone_by,
    }) = action
    else {
        return Ok(None);
    };
    let items: Vec<Item> = sqlx::query_as(
        "SELECT placement_id,state,before,after,error FROM action_items WHERE action_id=? ORDER BY position",
    )
    .bind(id).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut changes = Vec::new();
    let mut failures = Vec::new();
    for item in items {
        match item.state.as_str() {
            "done" => changes.push(MailActionChange {
                id: item.placement_id,
                before: item.before.context("missing original message location")?.0,
                after: item.after.context("missing changed message location")?.0,
            }),
            "failed" | "uncertain" | "skipped" => failures.push(MailActionFailure {
                id: item.placement_id,
                error: item.error.context("missing action failure text")?,
                status: if item.state == "uncertain" {
                    MailActionFailureStatus::Uncertain
                } else if item.state == "skipped" {
                    MailActionFailureStatus::Skipped
                } else {
                    MailActionFailureStatus::Failed
                },
            }),
            _ => {}
        }
    }
    Ok(Some(MailActionResult {
        id: id.into(),
        request_id,
        state,
        error: failures.first().map(|failure| failure.error.clone()),
        changes,
        failures,
        undo_of,
        undone_by,
    }))
}

#[derive(FromRow)]
struct Summary {
    id: String,
    payload: Json<MailActionRequest>,
    created_at: i64,
    finished_at: Option<i64>,
    error: Option<String>,
    state: MailActionState,
    undo_of: Option<String>,
    undone_by: Option<String>,
}

pub(super) async fn history(db: &SqlitePool, limit: u32) -> Result<Vec<MailActionHistoryItem>> {
    let rows: Vec<Summary> = sqlx::query_as(
        "SELECT a.id,a.payload,a.created_at,a.finished_at,a.undo_of,
           (SELECT u.id FROM actions u WHERE u.undo_of=a.id AND u.finished_at IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM action_items i WHERE i.action_id=u.id AND i.state<>'done')) AS undone_by,
           a.error,a.state
         FROM actions a WHERE type IN ('message','transfer','triage-batch') ORDER BY a.created_at DESC,a.rowid DESC LIMIT ?",
    )
    .bind(limit).fetch_all(db).await?;
    Ok(rows
        .into_iter()
        .map(|row| MailActionHistoryItem {
            id: row.id,
            kind: row.payload.action,
            state: row.state,
            error: row.error,
            created_at: row.created_at * 1000,
            finished_at: row.finished_at.map(|time| time * 1000),
            undo_of: row.undo_of,
            undone_by: row.undone_by,
            count: row.payload.message_ids.len(),
            folder: row.payload.0.folder,
        })
        .collect())
}
