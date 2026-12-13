use aide::axum::ApiRouter;
use axum::{Json, extract::State, http::StatusCode};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, QueryBuilder, Sqlite};

use crate::{
    api::{Actor, ApiError, Body, Server},
    dav, search_ai,
    sync::{self, ImapSyncOutcome, ImapSyncTrigger},
};

mod queue;
mod status;
mod system;
pub(crate) use status::{UserStatus, workspace_status};
pub(crate) use system::LiveSystemSnapshot;

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/sync",
            aide::axum::routing::post_with(request_sync, |op| {
                op.summary("Queue a sync of all configured services.")
                    .description(
                        "Queues IMAP sync jobs, CalDAV and CardDAV refresh jobs and embedding work \
                         for the signed-in user, as `source` selects. \
                         Answers with 202 and the IDs of the queued jobs. \
                         The jobs run in the background, so the answer does not include their results.",
                    )
                    .response::<202, Json<SyncScheduled>>()
            }),
        )
        .merge(queue::routes())
        .merge(status::routes())
        .merge(system::routes())
}

/// The services that a sync request covers: `all` (mail, groupware and embeddings), `mail`
/// (IMAP accounts), `groupware` (CalDAV and CardDAV services) or `embeddings` (semantic search).
#[derive(Clone, Copy, Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum SyncSource {
    #[default]
    All,
    Mail,
    Groupware,
    Embeddings,
}

/// A request to sync the signed-in user's configured services.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SyncRequest {
    /// Which configured services to sync. Defaults to `all`.
    #[serde(default)]
    source: SyncSource,
}

/// The background work that a sync request queued.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SyncScheduled {
    /// The services that the request covered.
    source: SyncSource,
    /// IDs of the queued IMAP and DAV jobs. Empty when the user has no matching service.
    job_ids: Vec<i64>,
    /// Whether embedding work was queued.
    embeddings_queued: bool,
}

/// Queue a sync for the signed-in user's configured services.
async fn request_sync(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(request): Body<SyncRequest>,
) -> Result<(StatusCode, Json<SyncScheduled>), ApiError> {
    let mut job_ids = Vec::new();
    if matches!(request.source, SyncSource::All | SyncSource::Mail) {
        job_ids.extend(
            sync::enqueue_configured_with_trigger(
                &server.store,
                &server.queue,
                user,
                Some(ImapSyncTrigger::Requested),
            )
            .await
            .map_err(ApiError::internal)?,
        );
    }
    if matches!(request.source, SyncSource::All | SyncSource::Groupware) {
        job_ids.extend(
            dav::enqueue_configured(&server.store, &server.queue, user)
                .await
                .map_err(ApiError::internal)?,
        );
    }
    let embeddings_queued = if matches!(request.source, SyncSource::All | SyncSource::Embeddings) {
        search_ai::enqueue_for_user(&server.store, &server.queue, user)
            .await
            .map_err(ApiError::internal)?
    } else {
        false
    };
    Ok((
        StatusCode::ACCEPTED,
        Json(SyncScheduled {
            source: request.source,
            job_ids,
            embeddings_queued,
        }),
    ))
}

/// The number of the user's background jobs in one queue state.
#[derive(Serialize, FromRow, JsonSchema)]
struct StateCount {
    /// River job state, such as `available`, `running`, `completed` or `discarded`.
    state: String,
    /// Number of jobs in this state.
    count: i64,
}

async fn counts<'e>(
    db: impl Executor<'e, Database = Sqlite>,
    user: i64,
) -> Result<Vec<StateCount>, ApiError> {
    sqlx::query_as(
        "SELECT j.state, COUNT(*) AS count
         FROM job_runs r JOIN river_job j ON j.id=r.job_id
         WHERE r.user_id=? GROUP BY j.state ORDER BY j.state",
    )
    .bind(user)
    .fetch_all(db)
    .await
    .map_err(ApiError::internal)
}

/// A background job of the signed-in user.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Job {
    /// River job ID.
    id: i64,
    /// Job kind, such as `sync_imap`, `sync_inbox` or `sync_dav`.
    kind: String,
    /// River job state, such as `available`, `running`, `retryable` or `completed`.
    state: String,
    /// Number of attempts that River has started.
    attempt: i64,
    /// Number of attempts before River discards the job.
    max_attempts: i64,
    /// Recorded IMAP metadata. Older jobs may have no run record.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[sqlx(skip)]
    imap_sync: Option<ImapSyncRun>,
}

/// The recorded run of an IMAP sync job.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ImapSyncRun {
    /// ID of the mail account that the job syncs.
    service_id: i64,
    /// Why the job was originally enqueued, when known.
    trigger: Option<ImapSyncTrigger>,
    /// The latest claimed attempt, independent of the queue's current state.
    latest_attempt: Option<ImapSyncAttempt>,
}

/// The latest attempt of an IMAP sync job and its recorded counts.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ImapSyncAttempt {
    /// River's attempt number at claim time, before any snooze adjustment.
    number: i64,
    /// When River claimed the attempt.
    #[schemars(extend("format" = "date-time"))]
    started_at: String,
    /// When the worker stopped or River finalized a cancellation, when recorded.
    #[schemars(extend("format" = "date-time"))]
    finished_at: Option<String>,
    /// The recorded attempt outcome, when known. River still owns job retries and state.
    outcome: Option<ImapSyncOutcome>,
    /// Number of folders found on the server, when recorded.
    folders_discovered: Option<i64>,
    /// Number of folders synced, when recorded.
    folders_synced: Option<i64>,
    /// Number of messages on the server in the synced folders, when recorded.
    messages_remote: Option<i64>,
    /// Number of messages stored locally by this attempt, when recorded.
    messages_imported: Option<i64>,
}

/// A recent background job with its queue timestamps.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct RecentJob {
    #[serde(flatten)]
    job: Job,
    #[serde(skip)]
    #[schemars(skip)]
    provider_service_id: Option<i64>,
    /// When the job was queued.
    #[schemars(extend("format" = "date-time"))]
    created_at: Option<String>,
    /// Scheduling time stored in the queue, including retry backoff.
    #[schemars(extend("format" = "date-time"))]
    scheduled_at: Option<String>,
    /// When the latest attempt started.
    #[schemars(extend("format" = "date-time"))]
    attempted_at: Option<String>,
    /// When the job completed, was discarded or was cancelled.
    #[schemars(extend("format" = "date-time"))]
    finalized_at: Option<String>,
}

#[derive(FromRow)]
struct RecentJobRow {
    #[sqlx(flatten)]
    job: Job,
    created_at: Option<String>,
    scheduled_at: Option<String>,
    attempted_at: Option<String>,
    finalized_at: Option<String>,
    service_id: Option<i64>,
    provider_service_id: Option<i64>,
    trigger: Option<ImapSyncTrigger>,
    run_attempt: Option<i64>,
    same_claim: bool,
    finished_at: Option<String>,
    outcome: Option<ImapSyncOutcome>,
    folders_discovered: Option<i64>,
    folders_synced: Option<i64>,
    messages_remote: Option<i64>,
    messages_imported: Option<i64>,
}

impl RecentJobRow {
    fn latest_attempt(&self, started_at: String) -> Option<ImapSyncAttempt> {
        let current_number = self.job.attempt;
        let mut attempt = ImapSyncAttempt {
            number: current_number,
            started_at,
            finished_at: None,
            outcome: None,
            folders_discovered: None,
            folders_synced: None,
            messages_remote: None,
            messages_imported: None,
        };
        let state = self.job.state.as_str();
        let compatible_outcome = match self.outcome {
            Some(ImapSyncOutcome::Succeeded | ImapSyncOutcome::Skipped) => state == "completed",
            Some(ImapSyncOutcome::Failed) => matches!(
                state,
                "retryable" | "discarded" | "cancelled" | "available" | "scheduled"
            ),
            Some(ImapSyncOutcome::Cancelled | ImapSyncOutcome::Deferred) => {
                matches!(state, "available" | "scheduled" | "cancelled")
            }
            None => false,
        };
        // A snooze keeps the claim timestamp and subtracts the counted attempt.
        let same_attempt = self.run_attempt == Some(current_number)
            || (matches!(
                self.outcome,
                Some(ImapSyncOutcome::Cancelled | ImapSyncOutcome::Deferred)
            ) && self.run_attempt == Some(current_number + 1));
        if self.same_claim && same_attempt && compatible_outcome {
            attempt.number = self.run_attempt.unwrap_or(current_number);
            attempt.finished_at.clone_from(&self.finished_at);
            attempt.outcome = self.outcome;
            attempt.folders_discovered = self.folders_discovered;
            attempt.folders_synced = self.folders_synced;
            attempt.messages_remote = self.messages_remote;
            attempt.messages_imported = self.messages_imported;
        } else if current_number == 0 || matches!(state, "available" | "pending" | "scheduled") {
            // These queue states can follow a snooze. Without a recorded
            // result, the current attempt counter may understate the claim.
            return None;
        } else if state == "cancelled" {
            attempt.finished_at.clone_from(&self.finalized_at);
            attempt.outcome = Some(ImapSyncOutcome::Cancelled);
        }
        Some(attempt)
    }

    fn into_job(mut self) -> RecentJob {
        self.job.imap_sync = self.service_id.map(|service_id| ImapSyncRun {
            service_id,
            trigger: self.trigger,
            latest_attempt: self
                .attempted_at
                .clone()
                .and_then(|time| self.latest_attempt(time)),
        });
        RecentJob {
            job: self.job,
            provider_service_id: self.service_id.or(self.provider_service_id),
            created_at: self.created_at,
            scheduled_at: self.scheduled_at,
            attempted_at: self.attempted_at,
            finalized_at: self.finalized_at,
        }
    }
}

async fn recent_jobs<'e>(
    db: impl Executor<'e, Database = Sqlite>,
    user: i64,
    limit: i64,
    before_id: Option<i64>,
    sync_only: bool,
) -> Result<Vec<RecentJob>, ApiError> {
    // River accepts UTC date-time text, integer Unix seconds and real Julian days.
    let mut query = QueryBuilder::new(
        "SELECT j.id,j.kind,j.state,j.attempt,j.max_attempts,
                strftime('%Y-%m-%dT%H:%M:%fZ',j.created_at,
                    CASE typeof(j.created_at) WHEN 'integer' THEN 'unixepoch' ELSE '+0 seconds' END) AS created_at,
                strftime('%Y-%m-%dT%H:%M:%fZ',j.scheduled_at,
                    CASE typeof(j.scheduled_at) WHEN 'integer' THEN 'unixepoch' ELSE '+0 seconds' END) AS scheduled_at,
                strftime('%Y-%m-%dT%H:%M:%fZ',j.attempted_at,
                    CASE typeof(j.attempted_at) WHEN 'integer' THEN 'unixepoch' ELSE '+0 seconds' END) AS attempted_at,
                strftime('%Y-%m-%dT%H:%M:%fZ',j.finalized_at,
                    CASE typeof(j.finalized_at) WHEN 'integer' THEN 'unixepoch' ELSE '+0 seconds' END) AS finalized_at,
                r.account_id AS provider_service_id,
                CASE WHEN j.kind='sync_imap' THEN r.account_id END AS service_id,r.trigger,r.attempt AS run_attempt,COALESCE(r.claimed_at=j.attempted_at,0) AS same_claim,
                r.finished_at,r.outcome,r.folders_discovered,r.folders_synced,r.messages_remote,r.messages_imported
         FROM job_runs r JOIN river_job j ON j.id=r.job_id
         WHERE r.user_id=",
    );
    query.push_bind(user);
    if let Some(before) = before_id {
        query.push(" AND r.job_id<").push_bind(before);
    }
    if sync_only {
        query.push(" AND j.kind IN ('sync_imap','sync_inbox','sync_dav')");
    }
    let rows: Vec<RecentJobRow> = query
        .push(" ORDER BY r.job_id DESC LIMIT ")
        .push_bind(limit)
        .build_query_as()
        .fetch_all(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(rows.into_iter().map(RecentJobRow::into_job).collect())
}
