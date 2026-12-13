use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State};
use serde::Serialize;
use sqlx::{FromRow, SqliteConnection, SqlitePool};

use crate::{auth, search_ai::provider::ModelUsage};

use super::{Actor, ApiError, Provider, Server};

const DAY_MS: i64 = 86_400_000;
const MODEL_LIMIT: i64 = 12;

#[cfg(test)]
mod tests;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/ai/usage",
            get_with(ai_usage, |op| {
                op.summary("Summarize AI usage by purpose and model.")
                    .description(
                        "Returns request counts, errors, durations, tokens and known cost for all \
                     retained AI requests, grouped by purpose, provider and model. Postroom keeps \
                     measurements for about 90 days. This operation makes no provider calls.",
                    )
            }),
        )
        .api_route(
            "/api/ai/usage/summary",
            get_with(ai_usage_windows, |op| {
                op.summary("Read AI usage for the last day and 30 days.")
                    .description(
                        "Returns totals for the last 24 hours and the last 30 days, and the 12 \
                         most recently used provider, model and purpose groups. Token counts and \
                         cost are null when no request in a total reported them. This operation \
                         makes no provider calls.",
                    )
            }),
        )
}

/// Why Postroom sent an AI request.
///
/// - `embed`: embedding mail text for the semantic search index.
/// - `search`: embedding a search query.
/// - `classify`: AI tagging of a message.
/// - `test`: a settings test with synthetic data.
/// - `extract`: Inbox highlight selection or extraction.
#[derive(Clone, Copy, Serialize, sqlx::Type, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(in crate::search_ai) enum UsagePurpose {
    Embed,
    Search,
    Classify,
    Test,
    /// Inbox highlight selection or extraction with the tagging model or the highlight chat model.
    Extract,
}

pub(in crate::search_ai) struct Measurement<'a> {
    pub purpose: UsagePurpose,
    pub provider: Provider,
    pub model: &'a str,
    pub duration_ms: i64,
    pub items: usize,
    pub usage: ModelUsage,
    pub ok: bool,
}

pub(in crate::search_ai) async fn record_measurement(
    db: &SqlitePool,
    measurement: Measurement<'_>,
) {
    if let Err(error) = save_measurement(db, measurement, auth::now()).await {
        let failure = crate::logging::Failure::of_error(&error);
        tracing::warn!(%failure, "could not record AI request usage");
    }
}

async fn save_measurement(db: &SqlitePool, data: Measurement<'_>, at: i64) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    let cost = data
        .usage
        .cost
        .filter(|cost| cost.is_finite() && *cost >= 0.0);
    let id = sqlx::query(
        "INSERT INTO ai_requests
             (purpose,provider,model,duration_ms,items,input_tokens,output_tokens,cost,ok,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(data.purpose)
        .bind(data.provider.as_str())
        .bind(data.model)
        .bind(data.duration_ms)
        .bind(data.items as i64)
        .bind(data.usage.input_tokens)
        .bind(data.usage.output_tokens)
        .bind(cost)
        .bind(data.ok)
        .bind(at)
        .execute(&mut *tx)
        .await?
        .last_insert_rowid();
    if id % 100 == 0 {
        sqlx::query("DELETE FROM ai_requests WHERE created_at<?")
            .bind(at - 90 * DAY_MS)
            .execute(&mut *tx)
            .await?;
    }
    crate::live::publish(&mut *tx, crate::live::Topic::AiUsage).await?;
    tx.commit().await
}

/// Retained AI request measurements for one purpose, provider and model.
#[derive(Serialize, FromRow, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageSummary {
    /// Why Postroom sent the requests.
    purpose: UsagePurpose,
    /// Model service.
    provider: Provider,
    /// Provider model identifier.
    model: String,
    /// Number of retained requests.
    requests: i64,
    /// Requests that failed.
    errors: i64,
    /// Combined request duration in milliseconds.
    duration_ms: i64,
    /// Total processed inputs, including each chunk in embedding batches.
    items: i64,
    /// Sum of known input token counts.
    input_tokens: Option<i64>,
    /// Sum of known output token counts.
    output_tokens: Option<i64>,
    /// Known cost in USD, including estimates from model prices.
    cost: Option<f64>,
}

/// Summarize the current user's retained AI request measurements by purpose and model.
async fn ai_usage(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Vec<UsageSummary>>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    usage_summary(&mailbox.db).await.map(Json)
}

pub(crate) async fn usage_summary(db: &SqlitePool) -> Result<Vec<UsageSummary>, ApiError> {
    sqlx::query_as(
        "SELECT purpose,provider,model,count(*) AS requests,count(*) FILTER(WHERE ok=0) AS errors,
            sum(duration_ms) AS duration_ms,sum(items) AS items,sum(input_tokens) AS input_tokens,
            sum(output_tokens) AS output_tokens,sum(cost) AS cost
         FROM ai_requests GROUP BY purpose,provider,model ORDER BY purpose,model,provider",
    )
    .fetch_all(db)
    .await
    .map_err(ApiError::internal)
}

/// AI request totals for one time window.
#[derive(FromRow, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct UsageWindowTotals {
    /// Number of requests.
    requests: i64,
    /// Requests that failed.
    failed: i64,
    /// Total processed inputs, including each chunk in embedding batches.
    items: i64,
    /// Total measured request duration in milliseconds.
    duration_ms: i64,
    /// Sum of reported input tokens. Null when no measurement reported input tokens.
    input_tokens: Option<i64>,
    /// Sum of reported output tokens. Null when no measurement reported output tokens.
    output_tokens: Option<i64>,
    /// Known cost in USD. Null when no provider amount or estimate was available.
    cost: Option<f64>,
}

/// AI request totals for one provider, model and purpose in the 30-day window.
#[derive(FromRow, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct UsageWindowModel {
    /// Why Postroom sent the requests.
    purpose: UsagePurpose,
    /// Model service.
    provider: Provider,
    /// Provider model identifier.
    model: String,
    /// Latest measured request time in Unix milliseconds.
    last_at: i64,
    #[sqlx(flatten)]
    #[serde(flatten)]
    totals: UsageWindowTotals,
}

/// AI request totals for the last 24 hours and 30 days.
#[derive(Serialize, schemars::JsonSchema)]
struct UsageWindows {
    /// Measurements from the last 24 hours.
    day: UsageWindowTotals,
    /// Measurements from the last 30 days.
    month: UsageWindowTotals,
    /// The 12 most recent provider, model and purpose groups from the 30-day window.
    models: Vec<UsageWindowModel>,
}

macro_rules! window_sql {
    ($select:literal, $tail:literal) => {
        concat!(
            "SELECT ", $select,
            "count(*) AS requests,count(*) FILTER(WHERE ok=0) AS failed,
             coalesce(sum(items),0) AS items,coalesce(sum(duration_ms),0) AS duration_ms,
             sum(input_tokens) AS input_tokens,sum(output_tokens) AS output_tokens,sum(cost) AS cost
             FROM ai_requests WHERE created_at BETWEEN ?1 AND ?2 ", $tail
        )
    };
}

async fn totals(db: &mut SqliteConnection, since: i64, at: i64) -> sqlx::Result<UsageWindowTotals> {
    sqlx::query_as(window_sql!("", ""))
        .bind(since)
        .bind(at)
        .fetch_one(db)
        .await
}

async fn windows(db: &SqlitePool, at: i64) -> sqlx::Result<UsageWindows> {
    let mut tx = db.begin().await?;
    let month_start = at - 30 * DAY_MS;
    let day = totals(&mut tx, at - DAY_MS, at).await?;
    let month = totals(&mut tx, month_start, at).await?;
    let models = sqlx::query_as(window_sql!(
        "purpose,provider,model,max(created_at) AS last_at,",
        "GROUP BY provider,model,purpose ORDER BY last_at DESC,provider,model,purpose LIMIT ?3"
    ))
    .bind(month_start)
    .bind(at)
    .bind(MODEL_LIMIT)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(UsageWindows { day, month, models })
}

/// Read the signed-in user's AI request measurements for the last 24 hours and 30 days.
///
/// Both windows use inclusive Unix millisecond bounds. Unknown token counts and costs are null
/// when no request in a total supplies the corresponding measurement.
async fn ai_usage_windows(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<UsageWindows>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    windows(&mailbox.db, auth::now())
        .await
        .map(Json)
        .map_err(ApiError::internal)
}
