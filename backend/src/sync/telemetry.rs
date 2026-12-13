use anyhow::Result;
use jiff::Timestamp;
use riverqueue::{Job, JobState};
use schemars::JsonSchema;
use serde::Serialize;
use sqlx::{FromRow, SqlitePool, types::Json};

use super::{ImapResult, SyncImap};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Serialize, sqlx::Type, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub(crate) enum ImapSyncTrigger {
    /// Periodic sweep for services due to sync.
    Scheduled,
    /// Explicit workspace sync request.
    Requested,
    /// A provider change notification contributed to the watch wake.
    Idle,
    /// Catch-up when a watch started.
    WatchStart,
}

#[derive(Clone, Copy, Serialize, sqlx::Type, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub(crate) enum ImapSyncOutcome {
    Succeeded,
    /// The service or account was missing, disabled, or changed before sync.
    Skipped,
    Failed,
    /// The attempt received a cancellation signal, including on worker shutdown.
    Cancelled,
    /// Another worker held the service lock.
    Deferred,
}

#[derive(FromRow)]
pub(crate) struct ImapSyncProgress {
    pub id: i64,
    state: Option<String>,
    pub attempt: i32,
    pub max_attempts: i32,
    pub outcome: Option<ImapSyncOutcome>,
    pub folders_discovered: Option<i64>,
    pub folders_synced: Option<i64>,
    pub messages_imported: Option<i64>,
}

impl ImapSyncProgress {
    pub(crate) fn state(&self) -> Option<JobState> {
        self.state.as_deref()?.parse().ok()
    }
}

/// Read the requested tenant's jobs with results from their current claims.
pub(crate) async fn imap_sync_progress(
    db: &SqlitePool,
    user: i64,
    ids: &[i64],
) -> Result<Vec<ImapSyncProgress>> {
    Ok(sqlx::query_as(
        "SELECT requested.value AS id,j.state,COALESCE(j.attempt,0) AS attempt,
                COALESCE(j.max_attempts,0) AS max_attempts,m.outcome,
                m.folders_discovered,m.folders_synced,m.messages_imported
         FROM json_each(?) requested
         LEFT JOIN job_runs r ON r.job_id=requested.value AND r.user_id=?
         LEFT JOIN river_job j ON j.id=r.job_id AND j.kind='sync_imap'
           AND json_extract(j.args,'$.user_id')=r.user_id
         LEFT JOIN job_runs m ON m.job_id=j.id AND m.attempt=j.attempt
           AND m.claimed_at=j.attempted_at AND m.finished_at IS NOT NULL
           AND m.account_id=json_extract(j.args,'$.service_id')
         ORDER BY requested.value",
    )
    .bind(Json(ids))
    .bind(user)
    .fetch_all(db)
    .await?)
}

pub(super) async fn record_result(
    db: &SqlitePool,
    job: &Job<SyncImap>,
    result: &Result<ImapResult>,
) -> Result<()> {
    let Some(claimed_at) = job.row.attempted_at else {
        return Ok(());
    };
    let (outcome, stats) = match result {
        Ok(ImapResult::Succeeded(stats)) => (ImapSyncOutcome::Succeeded, Some(stats)),
        Ok(ImapResult::Skipped) => (ImapSyncOutcome::Skipped, None),
        Ok(ImapResult::Cancelled) => (ImapSyncOutcome::Cancelled, None),
        Ok(ImapResult::Deferred) => (ImapSyncOutcome::Deferred, None),
        Err(_) => (ImapSyncOutcome::Failed, None),
    };
    // River's SQLite claim timestamp has millisecond precision. A snoozed
    // job can be claimed again with the same attempt number.
    let claimed_at = claimed_at.strftime("%Y-%m-%d %H:%M:%S%.3f").to_string();
    let finished_at = Timestamp::now()
        .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    sqlx::query(
        "UPDATE job_runs SET attempt=j.attempt,claimed_at=j.attempted_at,finished_at=?,outcome=?,
          folders_discovered=?,folders_synced=?,messages_remote=?,messages_imported=?
         FROM river_job j WHERE j.id=job_runs.job_id AND job_runs.job_id=? AND job_runs.user_id=?
           AND job_runs.account_id=? AND j.kind='sync_imap' AND j.state='running' AND j.attempt=? AND j.attempted_at=?",
    )
    .bind(finished_at)
    .bind(outcome)
    .bind(
        stats
            .map(|s| i64::try_from(s.folders_discovered))
            .transpose()?,
    )
    .bind(stats.map(|s| i64::try_from(s.folders_synced)).transpose()?)
    .bind(stats.map(|s| s.messages_remote))
    .bind(
        stats
            .map(|s| i64::try_from(s.messages_imported))
            .transpose()?,
    )
    .bind(job.id())
    .bind(job.args.user_id)
    .bind(job.args.service_id)
    .bind(job.row.attempt)
    .bind(claimed_at)
    .execute(db)
    .await?;
    Ok(())
}
