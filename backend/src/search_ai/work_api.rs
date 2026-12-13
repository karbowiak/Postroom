//! Activity across all mailbox work. Provider messages and private payloads stay local.
use crate::{
    api::{Actor, ApiError, Body, Server},
    db::work::{self, Kind},
    live::Topic,
};
use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
use axum::{Json, extract::State};
use riverqueue::database::begin_sqlite_write;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/ai/work",
            get_with(overview, |op| {
                op.summary("Read background work status.").description(
                    "Returns counts, deadlines and the five latest problems for AI tagging, \
                     embedding, Inbox highlight, IMAP keyword and draft mirror work. Problem \
                     messages are fixed text and leave out provider replies. This operation makes \
                     no provider calls.",
                )
            }),
        )
        .api_route(
            "/api/ai/work/retry",
            post_with(retry, |op| {
                op.summary("Retry failed AI work.").description(
                    "Queues failed tagging, embedding or highlight work again: one item by id, \
                     or all failed items of the kind. Postroom then starts the matching worker, \
                     which can send requests to the AI provider.",
                )
            }),
        )
}

/// Queued, running and unsuccessful items for one kind of mailbox work.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct WorkSummary {
    /// Kind of work.
    kind: Kind,
    #[serde(flatten)]
    counts: work::Counts,
    /// Queued items waiting on a retry deadline.
    retrying: i64,
    /// Outstanding writes whose outcome needs confirmation.
    uncertain: i64,
    /// Next queued work deadline in Unix seconds.
    next_at: Option<i64>,
    /// Creation time of the oldest queued or running item in Unix seconds.
    oldest_at: Option<i64>,
    /// Latest unsuccessful attempts, newest first. Limited to five items.
    problems: Vec<WorkProblem>,
}

/// One unsuccessful work item.
#[derive(Serialize, JsonSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct WorkProblem {
    /// Work item identifier for a targeted retry.
    id: i64,
    /// Fixed explanation of the failure. Excludes remote responses.
    error: String,
    /// `failed`, `uncertain`, or `queued` for an item that waits for a retry.
    state: String,
    /// Attempts made so far.
    attempts: i64,
    /// Next attempt in Unix seconds, when a retry is scheduled.
    retry_at: Option<i64>,
    /// Last change in Unix seconds.
    updated_at: i64,
}

async fn overview(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Vec<WorkSummary>>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let mut summary = Vec::new();
    for kind in [
        Kind::Classify,
        Kind::Embed,
        Kind::Highlight,
        Kind::Keyword,
        Kind::Mirror,
    ] {
        let counts = work::counts(&mut tx, kind)
            .await
            .map_err(ApiError::internal)?;
        let (retrying, uncertain, next_at, oldest_at) = sqlx::query_as(
            "SELECT count(*) FILTER(WHERE state='queued' AND error IS NOT NULL),
                    count(*) FILTER(WHERE state='uncertain'),
                    min(max(created_at,due_at)) FILTER(WHERE state='queued'),
                    min(created_at) FILTER(WHERE state IN ('queued','running'))
             FROM work WHERE kind=?",
        )
        .bind(kind)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        let problems = sqlx::query_as(
            "SELECT id,state,attempts,CASE WHEN state='queued' THEN due_at END AS retry_at,updated_at,
                CASE kind WHEN 'classify' THEN 'Tagging request failed.'
                    WHEN 'embed' THEN 'Embedding request failed.'
                    WHEN 'highlight' THEN CASE WHEN error='Daily text quota reached.' THEN error ELSE 'Highlight request failed.' END
                    WHEN 'keyword' THEN 'IMAP keyword update failed.'
                    ELSE 'Draft update failed.' END AS error
             FROM work WHERE kind=? AND (state IN ('failed','uncertain') OR (state='queued' AND error IS NOT NULL))
             ORDER BY updated_at DESC,id DESC LIMIT 5",
        )
        .bind(kind)
        .fetch_all(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        summary.push(WorkSummary {
            retrying,
            uncertain,
            next_at,
            oldest_at,
            kind,
            counts,
            problems,
        });
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(summary))
}

/// Kind of AI work: `classify` for AI tagging, `embed` for semantic search, or `highlight` for
/// Inbox highlights.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum AiKind {
    Classify,
    Embed,
    Highlight,
}

/// Retry failed AI work of the requested kind.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Retry {
    /// Kind of work to retry.
    kind: AiKind,
    /// Omit to retry all failed items of this kind.
    id: Option<i64>,
}

/// Result of a work retry.
#[derive(Serialize, JsonSchema)]
struct Retried {
    /// Failed items queued again.
    retried: u64,
}

async fn retry(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<Retry>,
) -> Result<Json<Retried>, ApiError> {
    let kind = match input.kind {
        AiKind::Classify => Kind::Classify,
        AiKind::Embed => Kind::Embed,
        AiKind::Highlight => Kind::Highlight,
    };
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = begin_sqlite_write(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    if kind == Kind::Highlight {
        sqlx::query(
            "UPDATE highlights SET attempts=0,retry_at=NULL WHERE 'message:'||message_id IN
            (SELECT target FROM work WHERE kind='highlight' AND state='failed' AND (?1 IS NULL OR id=?1))",
        )
        .bind(input.id)
        .execute(&mut *tx).await.map_err(ApiError::internal)?;
    }
    let retried = sqlx::query(
        "UPDATE work SET attempts=0,state='queued',due_at=0,error=NULL,updated_at=unixepoch()
        WHERE kind=?1 AND state='failed' AND (?2 IS NULL OR id=?2)",
    )
    .bind(kind)
    .bind(input.id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?
    .rows_affected();
    if retried > 0 {
        super::publish(&mut tx, Topic::Activity).await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    if retried > 0 {
        match input.kind {
            AiKind::Classify => {
                super::classifier::enqueue_for_user(&server.store, &server.queue, user)
                    .await
                    .map_err(ApiError::internal)?;
            }
            AiKind::Embed => super::wake(&server, user).await,
            AiKind::Highlight => {
                crate::mail_grouped::highlights::enqueue_for_user(
                    &server.store,
                    &server.queue,
                    user,
                )
                .await
                .map_err(ApiError::internal)?;
            }
        }
    }
    Ok(Json(Retried { retried }))
}
