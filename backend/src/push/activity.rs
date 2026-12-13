use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
use axum::{
    Json,
    extract::{Path, State, rejection::PathRejection},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::{
    api::{Actor, ApiError, Server},
    auth::{self, Session},
};

use super::delivery::{DELIVERY_LIFETIME_MS, OUTCOME_WINDOW_MS, retry_rejected};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/queue/notifications",
            get_with(summary, |op| {
                op.summary("Read notification delivery activity.").description(
                    "Returns the signed-in user's pending deliveries by state, \
                     the outcomes of the last 24 hours and up to five recent delivery problems. \
                     Problem texts are fixed and contain no provider data.",
                )
            }),
        )
        .api_route(
            "/api/queue/notifications/{id}/retry",
            post_with(retry_notification, |op| {
                op.summary("Retry a rejected notification delivery.").description(
                    "Queues one push delivery again when the provider rejected it, \
                     the message is still unread and eligible, and the device and session still exist. \
                     `retried` is 0 when the problem is not eligible. \
                     Returns 400 for a malformed problem ID.",
                )
            }),
        )
}

/// Delivery counts for this user's devices. Outcome counts cover the last 24 hours.
#[derive(Serialize, JsonSchema, FromRow)]
struct DeliveryCounts {
    /// Deliveries awaiting their first attempt.
    waiting: i64,
    /// Currently leased by a worker.
    running: i64,
    /// Pending after one or more attempts.
    retrying: i64,
    /// Provider rejections, unavailable subscriptions and expired endpoints.
    failed: i64,
    /// Provider acceptances and desktop handoffs.
    done: i64,
    /// Expired, suppressed or revoked deliveries.
    cancelled: i64,
    /// Attempts without confirmation from the provider.
    uncertain: i64,
}

#[derive(FromRow)]
struct PendingSummary {
    #[sqlx(flatten)]
    counts: DeliveryCounts,
    next_at: Option<i64>,
    oldest_at: Option<i64>,
}

/// A delivery problem, with a fixed description that contains no provider data.
#[derive(Serialize, JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
struct DeliveryProblem {
    /// Outcome identifier used by the retry endpoint.
    id: i64,
    /// What happens next with the delivery.
    state: DeliveryState,
    /// Fixed description of the problem.
    error: String,
    /// Number of delivery attempts.
    attempts: i64,
    /// Attempt time in Unix milliseconds.
    at: i64,
    /// Scheduled retry time in Unix milliseconds.
    retry_at: Option<i64>,
    /// A confirmed rejection for the current subscription. Eligibility is checked again on retry.
    can_retry: bool,
}

/// The state of a delivery problem: `retry` (the server will attempt the delivery again),
/// `failed` (the delivery failed, and `canRetry` tells whether a manual retry is possible) or
/// `uncertain` (the provider did not confirm the delivery).
#[derive(Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum DeliveryState {
    Retry,
    Failed,
    Uncertain,
}

/// Notification deliveries in progress and recent outcomes.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct NotificationActivity {
    /// Delivery counts by state.
    counts: DeliveryCounts,
    /// Next delivery deadline in Unix milliseconds.
    next_at: Option<i64>,
    /// Earliest outstanding arrival or desktop test in Unix milliseconds.
    oldest_at: Option<i64>,
    /// Up to five recent delivery problems.
    #[schemars(length(max = 5))]
    problems: Vec<DeliveryProblem>,
}

macro_rules! deliveries_sql {
    ($select:literal) => {
        concat!(
            "WITH pending AS (
    SELECT p.device_id,p.notice_id,p.message_id,p.available_at,p.expires_at,p.attempts,d.transport,
           d.transport<>'desktop' AND coalesce(p.lease_until,0)>?2 AS running
    FROM push_deliveries p JOIN push_devices d ON (d.id,d.user_id)=(p.device_id,p.user_id)
    JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
    JOIN users a ON a.id=p.user_id AND a.disabled_at IS NULL
    WHERE p.user_id=?1 AND p.finished=0 AND p.expires_at>?2 AND s.expires_at>?2
      AND (p.send_started_at IS NULL OR p.lease_until>?2)
)",
            $select
        )
    };
}

async fn summary(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<NotificationActivity>, ApiError> {
    let at = auth::now();
    let mut queue = server
        .store
        .server
        .begin()
        .await
        .map_err(ApiError::internal)?;
    let counts_sql = deliveries_sql!(
        ", recent AS (
            SELECT outcome FROM push_outcomes WHERE user_id=?1 AND recorded_at>?3 AND recorded_at<=?2
         )
         SELECT
            count(*) FILTER(WHERE NOT running AND attempts=0) AS waiting,
            count(*) FILTER(WHERE running) AS running,
            count(*) FILTER(WHERE NOT running AND attempts>0) AS retrying,
            (SELECT count(*) FROM recent WHERE outcome IN ('rejected','unavailable','subscription_expired')) AS failed,
            (SELECT count(*) FROM recent WHERE outcome IN ('accepted','handed_off')) AS done,
            (SELECT count(*) FROM recent WHERE outcome IN ('expired','suppressed','revoked')) AS cancelled,
            (SELECT count(*) FROM recent WHERE outcome='uncertain') AS uncertain,
            min(available_at) FILTER(WHERE NOT running) AS next_at,
            min(CASE WHEN message_id IS NOT NULL THEN expires_at-?4 ELSE available_at END) AS oldest_at
         FROM pending"
    );
    let rollup: PendingSummary = sqlx::query_as(counts_sql)
        .bind(user)
        .bind(at)
        .bind(at - OUTCOME_WINDOW_MS)
        .bind(DELIVERY_LIFETIME_MS)
        .fetch_one(&mut *queue)
        .await
        .map_err(ApiError::internal)?;
    let problems = sqlx::query_as(deliveries_sql!(
        " SELECT o.id,CASE o.outcome WHEN 'uncertain' THEN 'uncertain'
              WHEN 'deferred' THEN 'retry' ELSE 'failed' END AS state,
            CASE o.outcome
              WHEN 'rejected' THEN 'Push provider rejected the delivery.'
              WHEN 'subscription_expired' THEN 'The push subscription expired.'
              WHEN 'unavailable' THEN 'Push delivery could not be started.'
              WHEN 'uncertain' THEN 'Push delivery could not be confirmed.'
              WHEN 'deferred' THEN 'Push delivery is scheduled for another attempt.'
            END AS error,
            o.attempts,o.recorded_at AS at,p.available_at AS retry_at,
            o.outcome='rejected' AND EXISTS(
                SELECT 1 FROM push_deliveries r
                JOIN push_devices d ON (d.id,d.user_id,d.generation)=(r.device_id,r.user_id,o.generation)
                JOIN sessions s ON (s.id,s.user_id)=(d.session_id,d.user_id)
                JOIN users a ON a.id=d.user_id
                WHERE (r.user_id,r.device_id,r.notice_id)=(o.user_id,o.device_id,o.notice_id)
                  AND r.finished=1 AND r.expires_at>?2 AND r.message_id IS NOT NULL
                  AND s.expires_at>?2 AND a.disabled_at IS NULL AND d.transport<>'desktop'
            ) AS can_retry
        FROM push_outcomes o LEFT JOIN pending p ON (p.device_id,p.notice_id)=(o.device_id,o.notice_id)
        WHERE o.user_id=?1 AND o.recorded_at>?3 AND o.recorded_at<=?2 AND (
            o.outcome IN ('rejected','subscription_expired','unavailable','uncertain')
            OR (o.outcome='deferred' AND NOT p.running)
        )
        ORDER BY o.recorded_at DESC,o.id DESC LIMIT ?4"
    ))
    .bind(user)
    .bind(at)
    .bind(at - OUTCOME_WINDOW_MS)
    .bind(5)
    .fetch_all(&mut *queue)
    .await.map_err(ApiError::internal)?;
    queue.commit().await.map_err(ApiError::internal)?;
    Ok(Json(NotificationActivity {
        counts: rollup.counts,
        next_at: rollup.next_at,
        oldest_at: rollup.oldest_at,
        problems,
    }))
}

/// The result of a retry request.
#[derive(Serialize, JsonSchema)]
struct NotificationRetry {
    /// Deliveries returned to the queue. Zero when no eligible rejection matches.
    #[schemars(range(max = 1))]
    retried: u64,
}

/// The delivery problem in this route.
#[derive(Deserialize, JsonSchema)]
struct NotificationProblemId {
    /// Notification problem ID from `problems[].id`.
    id: i64,
}

/// Retry one confirmed push rejection by its notification problem ID.
///
/// The delivery must still be eligible, unexpired and bound to the same current device and session.
/// Confirmed acceptance, unconfirmed delivery and retired rejection IDs cannot be replayed.
async fn retry_notification(
    session: Session,
    State(server): State<Server>,
    path: Result<Path<NotificationProblemId>, PathRejection>,
) -> Result<Json<NotificationRetry>, ApiError> {
    let Path(NotificationProblemId { id }) = path.map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "Invalid notification problem ID.".into(),
        )
    })?;
    let retried = retry_rejected(&server.store, &session, id).await?;
    Ok(Json(NotificationRetry { retried }))
}
