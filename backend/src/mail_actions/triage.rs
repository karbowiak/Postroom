use jiff::civil::Date;
use sqlx::{FromRow, Sqlite, Transaction, types::Json as SqlJson};

use super::*;
use journal::{
    Destination, Intent, Review, Source, archive_current, blocked, conflict, insert_action, source,
};

const BATCH_SIZE: usize = 100;
const REVIEW_SECONDS: i64 = 10 * 60;
const EXECUTE_SECONDS: i64 = 24 * 60 * 60;
const RETENTION_SECONDS: i64 = 7 * EXECUTE_SECONDS;

macro_rules! with_triage_scope {
    ($before:literal, $after:literal $(,)?) => {
        concat!($before, "
    f.path='INBOX' COLLATE NOCASE AND coalesce(f.role_override,f.role,'')<>'junk'
    AND p.junk=0 AND (? IS NULL OR EXISTS(
        SELECT 1 FROM message_tags a WHERE a.message_id=p.message_id AND a.state='accepted' AND a.tag_id=?
    ))
    AND (? IS NULL OR ?=(
        SELECT t.id FROM message_tags a JOIN tags t ON t.id=a.tag_id
        WHERE a.message_id=p.message_id AND a.state='accepted' AND t.bundle=1
        ORDER BY t.id LIMIT 1
    ))", $after)
    };
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(super) struct TagFilter {
    tag_id: Option<i64>,
    bundle_tag_id: Option<i64>,
}

/// The Inbox day and filters for an archive review.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MailTriagePreviewRequest {
    /// Inbox day as YYYY-MM-DD in `timeZone`, matched against the message date.
    day: String,
    /// IANA time zone of the day's boundaries, as on `/api/inbox`. Defaults to Europe/Copenhagen.
    time_zone: Option<String>,
    /// Restrict the review to one account.
    mail_account_id: Option<i64>,
    /// Select copies by their own read status.
    unread: Option<bool>,
    /// Select copies by their Flagged state. Flagged copies are counted as pinned and never archived.
    flagged: Option<bool>,
    /// Filter on the logical message's attachments.
    has_attachments: Option<bool>,
    /// Filter by an accepted tag. Mutually exclusive with bundleTagId.
    tag_id: Option<i64>,
    /// Select messages whose first accepted bundle tag, by tag ID, is this tag.
    bundle_tag_id: Option<i64>,
}

impl MailTriagePreviewRequest {
    fn bounds(&self) -> Result<(i64, i64), ApiError> {
        if [self.mail_account_id, self.tag_id, self.bundle_tag_id]
            .into_iter()
            .flatten()
            .any(|id| id <= 0)
        {
            return Err(bad("Choose valid account and tag IDs."));
        }
        if self.tag_id.is_some() && self.bundle_tag_id.is_some() {
            return Err(bad("Choose a tag filter or a winning bundle."));
        }
        let day: Date = self
            .day
            .parse()
            .map_err(|_| bad("Choose a valid inbox day."))?;
        if self.day != day.to_string() || day.year() < 1 {
            return Err(bad("Choose a valid inbox day."));
        }
        let tomorrow = day
            .tomorrow()
            .map_err(|_| bad("Choose a valid inbox day."))?;
        let tz = crate::mail_grouped::zone(self.time_zone.as_deref())
            .map_err(|_| bad("Choose a valid time zone."))?;
        let start = day
            .to_zoned_datetime(tz.clone())
            .map_err(ApiError::internal)?
            .timestamp()
            .as_second();
        let end = tomorrow
            .to_zoned_datetime(tz)
            .map_err(ApiError::internal)?
            .timestamp()
            .as_second();
        Ok((start, end))
    }

    fn tags(&self) -> TagFilter {
        TagFilter {
            tag_id: self.tag_id,
            bundle_tag_id: self.bundle_tag_id,
        }
    }
}

/// The batch to archive next.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct MailTriageExecuteRequest {
    /// One-based batch number returned in nextBatch. Repeating it reads the same result.
    batch: i64,
}

/// Review counts for one mail account.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailTriageAccountPreview {
    /// Mail account ID.
    mail_account_id: i64,
    /// Display name of the archive folder, or null when the account has none.
    archive_folder: Option<String>,
    /// Copies that the review will archive.
    eligible: i64,
    /// Flagged copies that stay in the Inbox.
    pinned: i64,
    /// Copies that cannot be archived because the account has no single usable archive folder.
    unavailable: i64,
}

/// Progress of one archive batch.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailTriageBatchStatus {
    /// One-based batch number.
    batch: i64,
    /// True when the batch's action finished.
    complete: bool,
    /// Copies in the batch.
    size: i64,
    /// Copies moved to the archive folder.
    archived: i64,
    /// Copies left alone because they changed after the review.
    skipped: i64,
    /// Copies that the server did not move.
    failed: i64,
    /// Copies with an unconfirmed outcome.
    uncertain: i64,
    /// Mail action that runs the batch, or null before the batch starts.
    action_id: Option<String>,
    /// Finished batch action to pass to the undo route, or null when it archived nothing or an undo exists.
    undo_action_id: Option<String>,
}

/// A frozen Inbox archive review with its totals and batch progress.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MailTriageStatus {
    /// Archive review UUID.
    id: String,
    /// Day and filters of the review.
    scope: MailTriagePreviewRequest,
    /// Counts for each account with matching copies.
    accounts: Vec<MailTriageAccountPreview>,
    /// Copies that the review will archive, over all accounts.
    eligible: i64,
    /// Flagged copies that stay in the Inbox.
    pinned: i64,
    /// Copies in accounts without a usable archive folder.
    unavailable: i64,
    /// True after the first batch was requested.
    confirmed: bool,
    /// Review deadline in Unix milliseconds.
    expires_at: i64,
    /// True when the deadline passed. Unstarted batches can no longer run.
    expired: bool,
    /// Copies archived so far.
    archived: i64,
    /// Copies skipped so far.
    skipped: i64,
    /// Copies that failed so far.
    failed: i64,
    /// Copies with an unconfirmed outcome so far.
    uncertain: i64,
    /// Copies in batches that have not finished.
    remaining: i64,
    /// Next batch to request, or null when finished or expired.
    next_batch: Option<i64>,
    /// Batch actions that can be undone, in batch order.
    undo_action_ids: Vec<String>,
    /// Progress of each batch, in order.
    batches: Vec<MailTriageBatchStatus>,
}

#[derive(FromRow)]
struct Operation {
    scope: SqlJson<MailTriagePreviewRequest>,
    accounts: SqlJson<Vec<MailTriageAccountPreview>>,
    confirmed_at: Option<i64>,
    expires_at: i64,
    expired: bool,
}

#[derive(FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    request_id: String,
    plans: SqlJson<Vec<Plan>>,
    action_id: Option<String>,
}

/// Freeze an Inbox archive review without writing to providers.
pub(super) async fn preview(
    Actor(user): Actor,
    State(server): State<Server>,
    request_source: RequestSource,
    Body(input): Body<MailTriagePreviewRequest>,
) -> Result<Json<MailTriageStatus>, ApiError> {
    rate_limit_for(
        &server.store,
        request_source,
        &format!("mail-triage-preview-{user}"),
        30,
        60_000,
    )
    .await?;
    let (start, end) = input.bounds()?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let id = create_preview(&mailbox.db, &input, start, end).await?;
    Ok(Json(load_status(&mailbox.db, &id).await?))
}

/// Read a frozen archive review and its batch outcomes.
pub(super) async fn status(
    Actor(user): Actor,
    State(server): State<Server>,
    path: ActionResource,
) -> Result<Json<MailTriageStatus>, ApiError> {
    let message = "A valid archive review ID is required.";
    let id = uuid(&MailActionPath::parse(path, message)?, message)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    journal::expire(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(load_status(&mailbox.db, &id).await?))
}

/// Confirm the review and execute its next batch, or read the claimed batch's progress.
pub(super) async fn execute(
    Actor(user): Actor,
    State(server): State<Server>,
    request_source: RequestSource,
    path: ActionResource,
    Body(input): Body<MailTriageExecuteRequest>,
) -> Result<Json<MailTriageStatus>, ApiError> {
    let message = "A valid archive review ID is required.";
    let path = MailActionPath::parse(path, message)?;
    rate_limit_for(
        &server.store,
        request_source,
        &format!("mail-actions-{user}"),
        180,
        60_000,
    )
    .await?;
    let id = uuid(&path, message)?;
    if input.batch <= 0 {
        return Err(bad("Choose a valid archive batch."));
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    journal::expire(db).await.map_err(ApiError::internal)?;
    let reservation = claim(db, &id, input.batch).await?;
    start_action(server, user, db, reservation, MailActionKind::Archive).await;
    let status = load_status(db, &id).await?;
    Ok(Json(status))
}

async fn create_preview(
    db: &SqlitePool,
    input: &MailTriagePreviewRequest,
    start: i64,
    end: i64,
) -> Result<String, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("DELETE FROM actions WHERE type='triage' AND expires_at<unixepoch()-?")
        .bind(RETENTION_SECONDS)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;

    let matches: Vec<Source> = sqlx::query_as(journal::select_source!(with_triage_scope!(
        "",
        "
           AND m.sent_at>=? AND m.sent_at<?
           AND (? IS NULL OR f.account_id=?) AND (? IS NULL OR (NOT p.seen)=?)
           AND (? IS NULL OR p.flagged=?) AND (? IS NULL OR m.has_attachments=?)
         ORDER BY f.account_id,m.sent_at DESC,p.id DESC",
    )))
    .bind(input.tag_id)
    .bind(input.tag_id)
    .bind(input.bundle_tag_id)
    .bind(input.bundle_tag_id)
    .bind(start)
    .bind(end)
    .bind(input.mail_account_id)
    .bind(input.mail_account_id)
    .bind(input.unread)
    .bind(input.unread)
    .bind(input.flagged)
    .bind(input.flagged)
    .bind(input.has_attachments)
    .bind(input.has_attachments)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let id = Uuid::new_v4().to_string();
    let mut batches = Vec::new();
    let mut accounts = Vec::new();
    let mut matches = matches.into_iter().peekable();
    while let Some(first) = matches.next() {
        let service = first.service_id;
        let destination_request = MailActionRequest {
            action: MailActionKind::Archive,
            message_ids: Vec::new(),
            folder: None,
            mail_account_id: Some(service),
            request_id: String::new(),
        };
        let destination = match journal::destination(&mut tx, &first, &destination_request).await {
            Ok(target) => target.filter(|folder| !folder.wire_name.eq_ignore_ascii_case("INBOX")),
            Err(ApiError(StatusCode::CONFLICT, _)) => None,
            Err(error) => return Err(error),
        };
        let account_messages = std::iter::once(first).chain(std::iter::from_fn(|| {
            if matches.peek()?.service_id != service {
                return None;
            }
            matches.next()
        }));
        accounts.push(create_batches(
            &mut batches,
            service,
            destination,
            input.tags(),
            account_messages,
        ));
    }
    // Serialize the entire frozen review once, even for a day with many batches.
    sqlx::query(
        "INSERT INTO actions(id,request_id,type,payload,state,created_at,finished_at,expires_at)
         VALUES(?1,?1,'triage',json_object('scope',json(?2),'batches',json(?3),'accounts',json(?4)),
             'done',unixepoch(),unixepoch(),unixepoch()+?5)",
    )
    .bind(&id)
    .bind(SqlJson(input))
    .bind(SqlJson(batches))
    .bind(SqlJson(accounts))
    .bind(REVIEW_SECONDS)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(id)
}

fn create_batches(
    batches: &mut Vec<Batch>,
    service: i64,
    destination: Option<Destination>,
    tags: TagFilter,
    messages: impl Iterator<Item = Source>,
) -> MailTriageAccountPreview {
    let mut account = MailTriageAccountPreview {
        mail_account_id: service,
        archive_folder: destination.as_ref().map(|target| target.name.clone()),
        ..Default::default()
    };
    let mut plans = Vec::with_capacity(BATCH_SIZE);
    let mut push_batch = |plans| {
        batches.push(Batch {
            request_id: Uuid::new_v4().to_string(),
            plans: SqlJson(plans),
            action_id: None,
        })
    };
    for source in messages {
        if source.flagged
            || source
                .flags
                .iter()
                .any(|flag| flag.eq_ignore_ascii_case("\\Flagged"))
        {
            account.pinned += 1;
        } else if let Some(target) = &destination {
            account.eligible += 1;
            plans.push(Plan {
                source,
                target: Some(target.clone()),
                review: Some(Review::Triage(tags)),
                transfer: None,
            });
            if plans.len() == BATCH_SIZE {
                push_batch(std::mem::replace(
                    &mut plans,
                    Vec::with_capacity(BATCH_SIZE),
                ));
            }
        } else {
            account.unavailable += 1;
        }
    }
    if !plans.is_empty() {
        push_batch(plans);
    }
    account
}

async fn operation(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<Operation, ApiError> {
    sqlx::query_as("SELECT payload->'scope' AS scope,payload->'accounts' AS accounts,payload->>'confirmedAt' AS confirmed_at,expires_at,expires_at<=unixepoch() AS expired FROM actions WHERE id=? AND type='triage'")
        .bind(id).fetch_optional(&mut **tx).await.map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Archive review not found.".into()))
}

pub(super) async fn eligible(
    tx: &mut Transaction<'_, Sqlite>,
    message: i64,
    tags: TagFilter,
) -> Result<bool> {
    Ok(sqlx::query_scalar(with_triage_scope!(
        "SELECT EXISTS(SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id WHERE p.id=? AND",
        ")",
    ))
    .bind(message)
    .bind(tags.tag_id)
    .bind(tags.tag_id)
    .bind(tags.bundle_tag_id)
    .bind(tags.bundle_tag_id)
    .fetch_one(&mut **tx)
    .await?)
}

async fn load_status(db: &SqlitePool, id: &str) -> Result<MailTriageStatus, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let operation = operation(&mut tx, id).await?;
    let batches: Vec<MailTriageBatchStatus> = sqlx::query_as(
        "WITH batches AS (
         SELECT key+1 AS sequence,value->'plans' AS plans,value->>'actionId' AS action_id
         FROM actions,json_each(payload,'$.batches') WHERE actions.id=? AND actions.type='triage')
         SELECT b.sequence AS batch,a.finished_at IS NOT NULL AS complete,json_array_length(b.plans) AS size,
                count(*) FILTER (WHERE i.state='done') AS archived,
                count(*) FILTER (WHERE i.state='skipped') AS skipped,
                count(*) FILTER (WHERE i.state='failed' ) AS failed,
                count(*) FILTER (WHERE i.state='uncertain') AS uncertain,b.action_id,
                CASE WHEN a.finished_at IS NOT NULL AND count(*) FILTER (WHERE i.state='done')>0
                     AND NOT EXISTS(
                       SELECT 1 FROM actions u WHERE u.undo_of=a.id AND
                         (u.finished_at IS NULL OR EXISTS(SELECT 1 FROM action_items ui
                           WHERE ui.action_id=u.id AND ui.state IN ('done','uncertain')))
                     ) THEN a.id END AS undo_action_id
         FROM batches b LEFT JOIN actions a ON a.id=b.action_id
         LEFT JOIN action_items i ON i.action_id=a.id
         GROUP BY b.sequence ORDER BY b.sequence",
    )
    .bind(id).fetch_all(&mut *tx).await.map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    let accounts = operation.accounts.0;
    let pending = || batches.iter().filter(|batch| !batch.complete);
    Ok(MailTriageStatus {
        id: id.into(),
        scope: operation.scope.0,
        eligible: accounts.iter().map(|account| account.eligible).sum(),
        pinned: accounts.iter().map(|account| account.pinned).sum(),
        unavailable: accounts.iter().map(|account| account.unavailable).sum(),
        accounts,
        confirmed: operation.confirmed_at.is_some(),
        expires_at: operation.expires_at * 1000,
        expired: operation.expired,
        archived: batches.iter().map(|batch| batch.archived).sum(),
        skipped: batches.iter().map(|batch| batch.skipped).sum(),
        failed: batches.iter().map(|batch| batch.failed).sum(),
        uncertain: batches.iter().map(|batch| batch.uncertain).sum(),
        remaining: pending().map(|batch| batch.size).sum(),
        next_batch: if operation.expired {
            None
        } else {
            pending().next().map(|batch| batch.batch)
        },
        undo_action_ids: batches
            .iter()
            .filter_map(|batch| batch.undo_action_id.clone())
            .collect(),
        batches,
    })
}

async fn claim(db: &SqlitePool, id: &str, sequence: i64) -> Result<Reservation, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let operation = operation(&mut tx, id).await?;
    let batch: Batch = sqlx::query_as("SELECT value->>'requestId' AS request_id,value->'plans' AS plans,value->>'actionId' AS action_id FROM actions,json_each(payload,'$.batches') WHERE actions.id=? AND key+1=?")
        .bind(id).bind(sequence).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Archive batch not found.".into()))?;
    if let Some(action) = batch.action_id {
        return Ok(Reservation::Existing(action));
    }
    if operation.expired {
        return Err(ApiError(
            StatusCode::GONE,
            "The archive review expired.".into(),
        ));
    }
    let next: Option<i64> = sqlx::query_scalar(
        "SELECT min(b.key+1) FROM actions t JOIN json_each(t.payload,'$.batches') b
         LEFT JOIN actions a ON a.id=b.value->>'actionId' WHERE t.id=? AND a.finished_at IS NULL",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if next != Some(sequence) {
        return Err(conflict("Continue the next archive batch."));
    }
    let snapshot = batch.plans.0;
    let target = snapshot
        .first()
        .and_then(Plan::move_target)
        .ok_or_else(|| {
            ApiError::internal(anyhow::anyhow!("missing reviewed archive destination"))
        })?;
    let service = snapshot[0].source.service_id;
    let destination_current = archive_current(&mut tx, service, target.id)
        .await
        .map_err(ApiError::internal)?;
    let input = MailActionRequest {
        action: MailActionKind::Archive,
        message_ids: snapshot
            .iter()
            .map(|plan| plan.source.placement_id)
            .collect(),
        folder: Some(target.name.clone()),
        mail_account_id: Some(service),
        request_id: batch.request_id,
    };
    let mut plans = Vec::new();
    let mut skipped = Vec::new();
    for plan in snapshot {
        let current = source(&mut tx, plan.source.placement_id)
            .await
            .map_err(ApiError::internal)?;
        let unchanged = current.is_some_and(|current| {
            current.message_id == plan.source.message_id
                && current.generation == plan.source.generation
                && current.revision == plan.source.revision
                && current.wire_name == plan.source.wire_name
                && current.place(current.flags.0.clone())
                    == plan.source.place(plan.source.flags.0.clone())
        });
        if destination_current
            && unchanged
            && eligible(&mut tx, plan.source.placement_id, operation.scope.tags())
                .await
                .map_err(ApiError::internal)?
            && !blocked(&mut tx, &plan.source, true, true)
                .await
                .map_err(ApiError::internal)?
        {
            plans.push(plan);
        } else {
            skipped.push(plan);
        }
    }
    if operation.confirmed_at.is_none() {
        sqlx::query(
            "UPDATE actions SET payload=json_set(payload,'$.confirmedAt',unixepoch()),expires_at=unixepoch()+? WHERE id=?",
        )
        .bind(EXECUTE_SECONDS)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    }
    let action_id = insert_action(&mut tx, Intent::Triage(&input), &plans, &skipped)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("UPDATE actions SET payload=json_set(payload,'$.batches['||(?3-1)||'].actionId',?1) WHERE id=?2")
        .bind(&action_id)
        .bind(id)
        .bind(sequence)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Reservation::New {
        id: action_id,
        plans,
    })
}
