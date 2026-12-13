//! Scheduled and requested backups. The scheduler queues a River job when a backup is due, an
//! administrator can queue one at once, and `database:backup --to-configured` runs one in its own
//! process. The backup lock, `backup.lock` in the data directory, lets one run at a time across
//! processes. Each run is recorded in `backup_runs`, from which Settings → System shows the last
//! success, the last failure by its category, and the next run.

use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, Sqlite, Transaction};
use tokio_util::sync::CancellationToken;

use super::{online, settings::Settings};
use crate::{auth::now, logging::Failure, storage, storage::Store};

/// The lock that one backup at a time holds.
pub(crate) const LOCK: &str = "backup";
const HOUR: i64 = 3_600_000;
/// A failed or interrupted backup is tried again after an hour, or after the interval when that
/// is shorter.
const RETRY_AFTER: i64 = HOUR;
/// A due backup that has not started an hour later is missed.
const GRACE: i64 = HOUR;
/// The runs that `backup_runs` keeps.
const HISTORY: i64 = 100;
const INTERRUPTED: &str = "The backup was interrupted: its process stopped.";

/// What started a backup.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
#[schemars(rename = "BackupTrigger")]
pub(crate) enum Trigger {
    /// The schedule, every `POSTROOM_BACKUP_INTERVAL_HOURS`.
    Scheduled,
    /// An administrator, with Back up now.
    Requested,
    /// `postroom-server database:backup --to-configured`.
    Command,
}

/// How a backup ended: `succeeded` when every destination has the archive, else `failed`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
#[schemars(rename = "BackupOutcome")]
pub(crate) enum Outcome {
    Succeeded,
    Failed,
}

/// One backup run. All times are Unix milliseconds.
#[derive(Clone, Debug, Serialize, JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "BackupRun")]
pub(crate) struct Run {
    /// Run ID. Higher IDs are newer.
    pub id: i64,
    /// What started the backup.
    pub trigger: Trigger,
    /// When the backup started.
    pub started_at: i64,
    /// When the backup ended. Null while it runs, or when its process stopped during it.
    pub finished_at: Option<i64>,
    /// How the backup ended. Null while it runs, or when its process stopped during it.
    pub outcome: Option<Outcome>,
    /// The archive's file name, such as `postroom-20261213T020000Z.tar.age`. Null when the
    /// backup made no archive.
    pub archive: Option<String>,
    /// The archive's size in bytes. Null when the backup made no archive.
    pub size: Option<i64>,
    /// The archive's SHA-256 in hexadecimal, to check a downloaded copy with. Null when the
    /// backup made no archive.
    pub sha256: Option<String>,
    /// What failed, by its category, such as `Could not upload the archive to S3: S3 returned
    /// HTTP 403`. It never quotes a provider's answer or a credential. Null unless it failed.
    pub failure: Option<String>,
}

/// The query of `Run` rows, ending with `rest`.
macro_rules! runs {
    ($rest:literal) => {
        concat!(
            "SELECT id,trigger,started_at,finished_at,outcome,archive,size,sha256,failure FROM backup_runs ",
            $rest
        )
    };
}

/// The query whether a backup job waits in the queue, or which one.
macro_rules! waiting {
    ($select:literal, $rest:literal) => {
        concat!(
            $select,
            " FROM river_job WHERE kind='backup' AND state IN ('available','pending','retryable','scheduled')",
            $rest
        )
    };
}

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "backup")]
struct BackupJob {
    trigger: Trigger,
}

struct BackupWorker {
    store: Store,
    shutdown: CancellationToken,
}

pub(crate) fn register_worker(
    workers: &mut Workers,
    store: Store,
    shutdown: CancellationToken,
) -> Result<()> {
    workers.add(crate::logging::Logged(BackupWorker { store, shutdown }))?;
    Ok(())
}

impl Worker<BackupJob> for BackupWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<BackupJob>) -> WorkerTimeout {
        // A large mailbox over a slow upload link takes hours. River must not take the job back
        // and start it again meanwhile.
        WorkerTimeout::After(Duration::from_secs(12 * 3600))
    }

    async fn work(&self, ctx: WorkContext, job: Job<BackupJob>) -> Result<WorkOutcome> {
        let cancel = self.shutdown.child_token();
        let job_cancel = ctx.cancellation_token().clone();
        let linked = cancel.clone();
        let watch = tokio::spawn(async move {
            job_cancel.cancelled().await;
            linked.cancel();
        });
        let ran = run(&self.store, job.args.trigger, &cancel).await;
        watch.abort();
        match ran? {
            // Another process backs up now; this job runs after it.
            Ran::Busy => Ok(WorkOutcome::Snooze(Duration::from_secs(60))),
            Ran::Off => Ok(WorkOutcome::Complete),
            Ran::Done(run) if run.outcome == Some(Outcome::Failed) => {
                // run() logged the failure's category; the job's line names the step.
                Err(anyhow!("Backup failed"))
            }
            Ran::Done(_) => Ok(WorkOutcome::Complete),
        }
    }
}

/// What `run` did.
pub(crate) enum Ran {
    /// No destination is set.
    Off,
    /// Another backup holds the lock.
    Busy,
    /// The run, as recorded.
    Done(Run),
}

/// Runs one backup to the configured destinations now, unless another one runs, and records it.
pub(crate) async fn run(
    store: &Store,
    trigger: Trigger,
    cancel: &CancellationToken,
) -> Result<Ran> {
    let settings = Settings::from_env(store.root())?;
    if !settings.configured() {
        tracing::info!("No backup destination is set");
        return Ok(Ran::Off);
    }
    // `status` checks the lock for a moment: look again before taking it as another backup's.
    let mut lock = None;
    for _ in 0..3 {
        lock = storage::try_lock_role(store.root(), LOCK)?;
        if lock.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let Some(_lock) = lock else {
        return Ok(Ran::Busy);
    };
    // A run that never finished had its process stop during it: this process holds the lock now.
    sqlx::query(
        "UPDATE backup_runs SET finished_at=?, outcome='failed', failure=? WHERE finished_at IS NULL",
    )
    .bind(now())
    .bind(INTERRUPTED)
    .execute(&store.server)
    .await?;
    let id: i64 =
        sqlx::query_scalar("INSERT INTO backup_runs(trigger,started_at) VALUES (?,?) RETURNING id")
            .bind(trigger)
            .bind(now())
            .fetch_one(&store.server)
            .await?;
    tracing::info!(?trigger, "Backup started");
    let started = Instant::now();
    let report = online::run(store, &settings, cancel).await;
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let (archive, size, sha256, failure) = match &report {
        Ok(report) => (
            Some(report.archive.name.as_str()),
            i64::try_from(report.archive.size).ok(),
            Some(report.archive.sha256.as_str()),
            (!report.failures.is_empty()).then(|| report.failures.join("; ")),
        ),
        Err(error) => (None, None, None, Some(Failure::of(error).to_string())),
    };
    let outcome = if failure.is_none() {
        Outcome::Succeeded
    } else {
        Outcome::Failed
    };
    sqlx::query(
        "UPDATE backup_runs SET finished_at=?, outcome=?, archive=?, size=?, sha256=?, failure=?
         WHERE id=?",
    )
    .bind(now())
    .bind(outcome)
    .bind(archive)
    .bind(size)
    .bind(sha256)
    .bind(&failure)
    .bind(id)
    .execute(&store.server)
    .await?;
    sqlx::query("DELETE FROM backup_runs WHERE id <= (SELECT max(id) FROM backup_runs) - ?")
        .bind(HISTORY)
        .execute(&store.server)
        .await?;
    match &failure {
        None => tracing::info!(archive, size, sha256, elapsed_ms, "Backup completed"),
        // A category built from fixed text (logging::Failure), never an error's own text.
        Some(failure) => tracing::warn!(archive, elapsed_ms, %failure, "Backup failed"),
    }
    let run = sqlx::query_as(runs!("WHERE id=?"))
        .bind(id)
        .fetch_one(&store.server)
        .await?;
    Ok(Ran::Done(run))
}

/// Queues a backup unless one waits in the queue already. Answers the waiting job's ID, and
/// whether this call queued it.
pub(super) async fn enqueue(
    tx: &mut Transaction<'static, Sqlite>,
    queue: &Client,
    trigger: Trigger,
) -> Result<(i64, bool)> {
    let waiting: Option<i64> =
        sqlx::query_scalar(waiting!("SELECT id", " ORDER BY id DESC LIMIT 1"))
            .fetch_optional(&mut **tx)
            .await?;
    if let Some(id) = waiting {
        return Ok((id, false));
    }
    // The schedule tries a failed backup again later; River does not.
    let job = queue
        .insert(BackupJob { trigger })
        .opts(InsertOpts::default().with_max_attempts(1))
        .tx(&mut *tx)
        .await?;
    Ok((job.id(), true))
}

/// Queues a backup when one is due (`next_due`). Answers whether it queued one.
pub(crate) async fn enqueue_due(store: &Store, queue: &Client) -> Result<bool> {
    let settings = Settings::from_env(store.root())?;
    if !settings.configured() {
        return Ok(false);
    }
    let last = last_run(store).await?;
    if last.as_ref().is_some_and(|run| run.finished_at.is_none())
        && storage::role_locked(store.root(), LOCK)?
    {
        return Ok(false);
    }
    let at = now();
    if next_due(last.as_ref(), &settings, at) > at {
        return Ok(false);
    }
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let (_, queued) = enqueue(&mut tx, queue, Trigger::Scheduled).await?;
    tx.commit().await?;
    Ok(queued)
}

async fn last_run(store: &Store) -> Result<Option<Run>> {
    Ok(sqlx::query_as(runs!("ORDER BY id DESC LIMIT 1"))
        .fetch_optional(&store.server)
        .await?)
}

/// When the next backup is due after run `last`: the interval after a success, an hour after a
/// failure or a run that did not finish, and `first` before any run.
fn next_due(last: Option<&Run>, settings: &Settings, first: i64) -> i64 {
    let interval = i64::from(settings.interval_hours) * HOUR;
    match last {
        None => first,
        Some(run) if run.outcome == Some(Outcome::Succeeded) => run.started_at + interval,
        Some(run) => run.started_at + interval.min(RETRY_AFTER),
    }
}

/// Where archives go.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "BackupDestination")]
pub(crate) struct Destination {
    /// `local` for `POSTROOM_BACKUP_DIR`, `s3` for `POSTROOM_BACKUP_S3_URL`.
    kind: DestinationKind,
    /// The directory, or `s3://bucket/prefix` with the endpoint's host when one is set. Never a
    /// credential.
    location: String,
}

/// A kind of backup destination.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[schemars(rename = "BackupDestinationKind")]
enum DestinationKind {
    Local,
    S3,
}

/// The backup settings and state. All times are Unix milliseconds.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "BackupStatus")]
pub(crate) struct Status {
    /// Where archives go. Empty when no destination is set: then no backups run.
    destinations: Vec<Destination>,
    /// Whether archives are encrypted with age. Encrypted databases stay encrypted inside an
    /// archive either way.
    encrypted: bool,
    /// The age public keys that archives are encrypted to. Empty without encryption.
    recipients: Vec<String>,
    /// Hours between scheduled backups.
    interval_hours: u32,
    /// How many archives each destination keeps.
    keep: u32,
    /// Whether a backup runs now.
    running: bool,
    /// Whether a backup waits in the queue.
    queued: bool,
    /// The last backup that reached every destination. Null before the first.
    last_success: Option<Run>,
    /// The last backup that failed, whether or not a success followed it. Null when none failed.
    last_failure: Option<Run>,
    /// When the next scheduled backup is due. Null when no destination is set.
    next_run_at: Option<i64>,
    /// Whether the scheduled backup is more than an hour late: the scheduler or the queue worker
    /// may not run.
    overdue: bool,
    /// The latest runs, newest first, up to 10.
    recent: Vec<Run>,
}

pub(crate) async fn status(store: &Store) -> Result<Status> {
    let settings = Settings::from_env(store.root())?;
    let recent: Vec<Run> = sqlx::query_as(runs!("ORDER BY id DESC LIMIT 10"))
        .fetch_all(&store.server)
        .await?;
    let last = |outcome: Outcome| {
        sqlx::query_as::<_, Run>(runs!("WHERE outcome=? ORDER BY id DESC LIMIT 1"))
            .bind(outcome)
            .fetch_optional(&store.server)
    };
    let last_success = last(Outcome::Succeeded).await?;
    let last_failure = last(Outcome::Failed).await?;
    let running = storage::role_locked(store.root(), LOCK)?;
    let queued: bool = sqlx::query_scalar(waiting!("SELECT EXISTS(SELECT 1", ")"))
        .fetch_one(&store.server)
        .await?;
    let mut destinations = Vec::new();
    if let Some(dir) = &settings.local {
        destinations.push(Destination {
            kind: DestinationKind::Local,
            location: dir.display().to_string(),
        });
    }
    if let Some(s3) = &settings.s3 {
        destinations.push(Destination {
            kind: DestinationKind::S3,
            location: s3.location(),
        });
    }
    let configured = settings.configured();
    // Before the first backup, one is due once this server started.
    let started = *crate::api::STARTED_AT * 1000;
    let next_run_at = configured.then(|| next_due(recent.first(), &settings, started));
    let overdue = configured && !running && next_run_at.is_some_and(|due| now() > due + GRACE);
    Ok(Status {
        destinations,
        encrypted: !settings.recipients.is_empty(),
        recipients: settings.recipients.names.clone(),
        interval_hours: settings.interval_hours,
        keep: settings.keep,
        running,
        queued,
        last_success,
        last_failure,
        next_run_at,
        overdue,
        recent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(started_at: i64, outcome: Option<Outcome>) -> Run {
        Run {
            id: 1,
            trigger: Trigger::Scheduled,
            started_at,
            finished_at: outcome.map(|_| started_at + 1000),
            outcome,
            archive: None,
            size: None,
            sha256: None,
            failure: None,
        }
    }

    #[test]
    fn a_failure_is_tried_again_sooner_than_the_interval() {
        let scratch = tempfile::tempdir().unwrap();
        let settings = Settings::for_tests(scratch.path().join("backups"), None);
        let day = 24 * HOUR;
        assert_eq!(next_due(None, &settings, 5), 5);
        assert_eq!(
            next_due(Some(&run(0, Some(Outcome::Succeeded))), &settings, 5),
            day
        );
        assert_eq!(
            next_due(Some(&run(0, Some(Outcome::Failed))), &settings, 5),
            HOUR
        );
        assert_eq!(next_due(Some(&run(0, None)), &settings, 5), HOUR);
    }
}
