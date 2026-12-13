use std::collections::HashMap;

use aide::axum::ApiRouter;
use axum::{
    Json,
    extract::{Query, State, rejection::QueryRejection},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, types::Json as SqlJson};

use super::{RecentJob, StateCount, counts, recent_jobs};
use crate::api::{Actor, ApiError, Server};

const PAGE_SIZE: i64 = 50;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/queue",
        aide::axum::routing::get_with(queue, |op| {
            op.summary("List the background job queue.").description(
                "Returns the signed-in user's job counts by state and a page of recent jobs, newest first. \
                 Each sync job names its account when the account still exists. \
                 Pass `nextBeforeId` as `beforeId` to read the next page. \
                 Returns 400 for an invalid `limit`, `beforeId` or `scope`.",
            )
        }),
    )
}

/// The jobs that a queue page lists: `all` jobs of the user, or `sync` for mail and groupware
/// sync jobs only.
#[derive(Clone, Copy, Default, PartialEq, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum QueueScope {
    #[default]
    All,
    Sync,
}

/// Filters and paging for the job queue.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueueQuery {
    /// Return job IDs strictly below this ID. Use nextBeforeId from the previous page.
    #[schemars(range(min = 1))]
    before_id: Option<i64>,
    /// Page size from 1 through 50. Defaults to 50.
    #[schemars(range(min = 1, max = 50))]
    limit: Option<i64>,
    /// Defaults to all jobs. Choose sync for mail and groupware history only.
    #[serde(default)]
    scope: QueueScope,
}

/// The protocol of a synced service: `imap` (mail account), `caldav` (calendar service) or
/// `carddav` (contacts service).
#[derive(Clone, Copy, PartialEq, Eq, Serialize, sqlx::Type, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum QueueServiceKind {
    Imap,
    Caldav,
    Carddav,
}

impl QueueServiceKind {
    fn sync_job(self) -> &'static str {
        match self {
            Self::Imap => "sync_imap",
            Self::Caldav | Self::Carddav => "sync_dav",
        }
    }
}

/// The account that a sync job syncs.
#[derive(Clone, FromRow, Serialize, JsonSchema)]
struct QueueService {
    /// Account ID.
    id: i64,
    /// Protocol of the account.
    kind: QueueServiceKind,
    /// Current account label. A mail account without a label shows `Mail`.
    label: String,
}

/// A recent job with the account that it syncs.
#[derive(Serialize, JsonSchema)]
struct QueueJob {
    #[serde(flatten)]
    job: RecentJob,
    /// Current label for the sync's service, when the service still exists.
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<QueueService>,
}

/// One page of the signed-in user's job queue.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct UserQueue {
    /// Counts for the signed-in user's entire queue, independently of the page and scope.
    counts: Vec<StateCount>,
    /// Jobs on this page, newest first.
    #[schemars(length(max = 50))]
    jobs: Vec<QueueJob>,
    /// Cursor for the next page, or null when this is the last page.
    next_before_id: Option<i64>,
}

async fn service_labels(
    server: &Server,
    user: i64,
    jobs: &[RecentJob],
) -> Result<HashMap<(&'static str, i64), QueueService>, ApiError> {
    let (mail, dav): (Vec<_>, Vec<_>) = jobs
        .iter()
        .filter_map(|job| Some((job.provider_service_id?, job.job.kind == "sync_imap")))
        .partition(|&(_, mail)| mail);
    if mail.is_empty() && dav.is_empty() {
        return Ok(HashMap::new());
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let rows: Vec<QueueService> = sqlx::query_as(
        "SELECT id,'imap' AS kind,coalesce(nullif(label,''),'Mail') AS label FROM accounts
         WHERE type='mail' AND id IN (SELECT value FROM json_each(?))
         UNION ALL SELECT id,type AS kind,label FROM accounts WHERE type IN ('caldav','carddav') AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(SqlJson(mail.into_iter().map(|(id, _)| id).collect::<Vec<_>>()))
    .bind(SqlJson(dav.into_iter().map(|(id, _)| id).collect::<Vec<_>>()))
    .fetch_all(&mailbox.db)
    .await
    .map_err(ApiError::internal)?;
    Ok(rows
        .into_iter()
        .map(|row| ((row.kind.sync_job(), row.id), row))
        .collect())
}

/// Read queue totals and a page of recent jobs with timestamps and sync service labels.
async fn queue(
    Actor(user): Actor,
    State(server): State<Server>,
    input: Result<Query<QueueQuery>, QueryRejection>,
) -> Result<Json<UserQueue>, ApiError> {
    let bad_filters = || ApiError(StatusCode::BAD_REQUEST, "Invalid queue filters.".into());
    let Query(query) = input.map_err(|_| bad_filters())?;
    let limit = query.limit.unwrap_or(PAGE_SIZE);
    if !(1..=PAGE_SIZE).contains(&limit) || query.before_id.is_some_and(|id| id <= 0) {
        return Err(bad_filters());
    }
    let mut tx = server
        .store
        .server
        .begin()
        .await
        .map_err(ApiError::internal)?;
    let counts = counts(&mut *tx, user).await?;
    let mut jobs = recent_jobs(
        &mut *tx,
        user,
        limit + 1,
        query.before_id,
        query.scope == QueueScope::Sync,
    )
    .await?;
    tx.commit().await.map_err(ApiError::internal)?;
    let has_more = jobs.len() > limit as usize;
    jobs.truncate(limit as usize);
    let next_before_id = jobs.last().filter(|_| has_more).map(|job| job.job.id);
    let labels = service_labels(&server, user, &jobs).await?;
    let jobs = jobs
        .into_iter()
        .map(|job| QueueJob {
            service: job
                .provider_service_id
                .and_then(|id| labels.get(&(job.job.kind.as_str(), id)).cloned()),
            job,
        })
        .collect();
    Ok(Json(UserQueue {
        counts,
        jobs,
        next_before_id,
    }))
}
