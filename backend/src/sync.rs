use std::time::Duration;

use anyhow::Result;
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, MaintenanceConfig, QueueConfig, WorkContext, WorkOutcome,
    Worker, WorkerTimeout, Workers,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::{db::accounts, imap, logging::Logged, storage::Store};

mod telemetry;
pub(crate) use telemetry::{ImapSyncOutcome, ImapSyncTrigger};
pub(crate) use telemetry::{ImapSyncProgress, imap_sync_progress};

#[allow(dead_code)]
pub fn queue(store: Store) -> Result<Client> {
    queue_with_concurrency(store, 4, CancellationToken::new())
}

pub fn queue_with_concurrency(
    store: Store,
    concurrency: usize,
    shutdown: CancellationToken,
) -> Result<Client> {
    let pool = store.server.clone();
    let mut workers = Workers::new();
    crate::backup::register_worker(&mut workers, store.clone(), shutdown.clone())?;
    workers.add(Logged(ImapWorker {
        store: store.clone(),
        shutdown,
    }))?;
    crate::dav::register_workers(&mut workers, store.clone())?;
    crate::outbox::register_workers(&mut workers, store.clone())?;
    crate::search_ai::register_workers(&mut workers, store.clone())?;
    crate::mail_grouped::highlights::register_worker(&mut workers, store.clone())?;
    crate::export::register_worker(&mut workers, store.clone())?;
    Ok(Client::builder(pool)
        .workers(workers)
        .queue("default", QueueConfig::new(concurrency))
        .job_timeout(Duration::from_secs(20))
        .maintenance(
            MaintenanceConfig::default()
                .with_rescue_after(Duration::from_secs(30))
                .with_rescuer_interval(Duration::from_secs(5)),
        )
        .build()?)
}

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "sync_imap")]
struct SyncImap {
    user_id: i64,
    service_id: i64,
    generation: i64,
    /// The one folder to read, by ID in the user's mailbox: a watched folder's IDLE notification.
    /// Without it, the job reads every folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder_id: Option<i64>,
    /// The scheduled check of every folder, which reads only the folders whose STATUS changed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    check: bool,
}

impl SyncImap {
    fn scope(&self) -> imap::SyncScope {
        match (self.folder_id, self.check) {
            (Some(folder), _) => imap::SyncScope::Folder(folder),
            (None, true) => imap::SyncScope::Check,
            (None, false) => imap::SyncScope::Account,
        }
    }
}

struct ImapWorker {
    store: Store,
    shutdown: CancellationToken,
}

impl Worker<SyncImap> for ImapWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<SyncImap>) -> WorkerTimeout {
        // Keep a short fixture timeout and rescue horizon while allowing large
        // provider runs to make durable progress across folders.
        WorkerTimeout::After(Duration::from_secs(9 * 60))
    }

    async fn work(&self, ctx: WorkContext, job: Job<SyncImap>) -> Result<WorkOutcome> {
        let result = self.run(&ctx, &job).await;
        if telemetry::record_result(&self.store.server, &job, &result)
            .await
            .is_err()
        {
            tracing::warn!("Could not record IMAP sync outcome");
        }
        match result? {
            ImapResult::Succeeded(_) | ImapResult::Skipped => Ok(WorkOutcome::Complete),
            ImapResult::Cancelled | ImapResult::Deferred => {
                Ok(WorkOutcome::Snooze(Duration::from_secs(2)))
            }
        }
    }
}

enum ImapResult {
    Succeeded(imap::SyncStats),
    Skipped,
    Cancelled,
    Deferred,
}

impl ImapWorker {
    // Each line carries the job's ID, kind and attempt from its span (logging::Logged).
    async fn run(&self, ctx: &WorkContext, job: &Job<SyncImap>) -> Result<ImapResult> {
        let scope = job.args.scope();
        let SyncImap {
            user_id,
            service_id,
            generation,
            ..
        } = job.args;
        self.store.mailbox(user_id).await?;
        let Some(mut lock) = imap::SyncLock::try_acquire(&self.store, user_id, service_id)? else {
            return Ok(ImapResult::Deferred);
        };
        let started = std::time::Instant::now();
        tracing::info!(
            user_id,
            service_id,
            scope = scope.label(),
            "IMAP sync started"
        );
        let result = tokio::select! {
            _ = self.shutdown.cancelled() => None,
            _ = ctx.cancellation_token().cancelled() => None,
            result = imap::sync(&self.store, user_id, service_id, generation, scope, &mut lock) => Some(result),
        };
        let Some(result) = result else {
            tracing::info!(user_id, service_id, "IMAP sync paused");
            return Ok(ImapResult::Cancelled);
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match &result {
            Ok(Some(stats)) => tracing::info!(
                user_id,
                service_id,
                elapsed_ms,
                scope = scope.label(),
                folders_discovered = stats.folders_discovered,
                folders_synced = stats.folders_synced,
                messages_remote = stats.messages_remote,
                messages_imported = stats.messages_imported,
                "IMAP sync completed"
            ),
            Ok(None) => tracing::info!(user_id, service_id, elapsed_ms, "IMAP sync skipped"),
            // imap::sync logs the failure's category, and logging::Logged then logs "Job failed".
            Err(_) => {}
        }
        Ok(match result? {
            Some(stats) => ImapResult::Succeeded(stats),
            None => ImapResult::Skipped,
        })
    }
}

pub(crate) async fn enqueue_service(
    store: &Store,
    river: &Client,
    user: i64,
    service: i64,
) -> Result<i64> {
    Ok(enqueue_imap(
        store,
        river,
        user,
        service,
        imap::SyncScope::Account,
        true,
        Some(ImapSyncTrigger::Requested),
    )
    .await?
    .0)
}

/// Queues a sync of the watched folder `path` after an IDLE notification or a watch starting. A
/// folder the mailbox does not know yet, such as the Inbox of a new account, gets a sync of every
/// folder.
pub(crate) async fn enqueue_watched_folder(
    store: &Store,
    river: &Client,
    user: i64,
    service: i64,
    path: &str,
    trigger: ImapSyncTrigger,
) -> Result<i64> {
    let mailbox = store.mailbox(user).await?;
    let folder: Option<i64> =
        sqlx::query_scalar("SELECT id FROM folders WHERE account_id=? AND path=? AND selectable")
            .bind(service)
            .bind(path)
            .fetch_optional(&mailbox.db)
            .await?;
    let scope = folder.map_or(imap::SyncScope::Account, imap::SyncScope::Folder);
    Ok(
        enqueue_imap(store, river, user, service, scope, true, Some(trigger))
            .await?
            .0,
    )
}

/// Queues a sync of `scope`, unless a queued job already covers it. With `follow_up`, a running
/// job does not count: it may have read the folder before the change that asks for this one.
async fn enqueue_imap(
    store: &Store,
    river: &Client,
    user: i64,
    service: i64,
    scope: imap::SyncScope,
    follow_up: bool,
    trigger: Option<ImapSyncTrigger>,
) -> Result<(i64, bool)> {
    let mailbox = store.mailbox(user).await?;
    let generation = accounts::get(&mut *mailbox.db.acquire().await?, service)
        .await?
        .filter(|a| a.kind == accounts::Kind::Mail)
        .ok_or_else(|| anyhow::anyhow!("Mail account does not exist."))?
        .generation;
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let active: Vec<(i64, String, Option<i64>, bool)> = sqlx::query_as(
        "SELECT j.id,j.state,json_extract(j.args,'$.folder_id'),
           coalesce(json_extract(j.args,'$.check'),0)
         FROM job_runs r JOIN river_job j ON j.id=r.job_id
         WHERE r.user_id=? AND j.kind='sync_imap' AND r.account_id=? AND json_extract(j.args,'$.generation')=?
           AND j.state IN ('available','scheduled','retryable','pending','running')
         ORDER BY (j.state='running'),j.id DESC",
    )
    .bind(user)
    .bind(service)
    .bind(generation)
    .fetch_all(&mut *tx)
    .await?;
    // Waiting jobs come first, so one is reused before a running one.
    let queued = active.iter().find(|(_, state, folder_id, check)| {
        let job = SyncImap {
            user_id: user,
            service_id: service,
            generation,
            folder_id: *folder_id,
            check: *check,
        };
        job.scope().covers(scope) && (!follow_up || state != "running")
    });
    if let Some((id, ..)) = queued {
        tx.commit().await?;
        return Ok((*id, false));
    }
    let job = river
        .insert(SyncImap {
            user_id: user,
            service_id: service,
            generation,
            folder_id: match scope {
                imap::SyncScope::Folder(folder) => Some(folder),
                _ => None,
            },
            check: scope == imap::SyncScope::Check,
        })
        .opts(InsertOpts::default().with_max_attempts(3))
        .tx(&mut tx)
        .await?;
    let id = job.id();
    sqlx::query("INSERT INTO job_runs(job_id,user_id,account_id,trigger) VALUES (?,?,?,?)")
        .bind(id)
        .bind(user)
        .bind(service)
        .bind(trigger)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((id, true))
}

pub async fn enqueue_configured(store: &Store, river: &Client, user: i64) -> Result<Vec<i64>> {
    enqueue_configured_with_trigger(store, river, user, None).await
}

pub(crate) async fn enqueue_configured_with_trigger(
    store: &Store,
    river: &Client,
    user: i64,
    trigger: Option<ImapSyncTrigger>,
) -> Result<Vec<i64>> {
    enqueue_configured_imap(store, river, user, true, trigger).await
}

pub(crate) async fn enqueue_waiting(
    store: &Store,
    river: &Client,
    user: i64,
    service: Option<i64>,
) -> Result<Vec<i64>> {
    let trigger = Some(ImapSyncTrigger::Requested);
    if let Some(service) = service {
        return Ok(vec![
            enqueue_imap(
                store,
                river,
                user,
                service,
                imap::SyncScope::Account,
                false,
                trigger,
            )
            .await?
            .0,
        ]);
    }
    enqueue_configured_imap(store, river, user, false, trigger).await
}

async fn enqueue_configured_imap(
    store: &Store,
    river: &Client,
    user: i64,
    follow_up: bool,
    trigger: Option<ImapSyncTrigger>,
) -> Result<Vec<i64>> {
    let mailbox = store.mailbox(user).await?;
    let services =
        accounts::list_kind(&mut *mailbox.db.acquire().await?, accounts::Kind::Mail).await?;
    let mut jobs = Vec::new();
    for service in services {
        jobs.push(
            enqueue_imap(
                store,
                river,
                user,
                service.id,
                imap::SyncScope::Account,
                follow_up,
                trigger,
            )
            .await?
            .0,
        );
    }
    Ok(jobs)
}

/// Queues the scheduled check of each mail account that is due. A queued or running sync of every
/// folder stands in for it.
pub async fn enqueue_due(store: &Store, river: &Client) -> Result<usize> {
    let mut inserted = 0;
    let mut failure = None;
    for user in imap::active_users(store).await? {
        let due = async {
            let mailbox = store.mailbox(user).await?;
            let accounts =
                accounts::list_kind(&mut *mailbox.db.acquire().await?, accounts::Kind::Mail)
                    .await?;
            let now = jiff::Timestamp::now().as_second();
            Ok::<_, anyhow::Error>(
                accounts
                    .into_iter()
                    .filter(|a| a.next_sync_at <= now)
                    .map(|a| a.id)
                    .collect::<Vec<_>>(),
            )
        }
        .await;
        match due {
            Ok(services) => {
                for service in services {
                    match enqueue_imap(
                        store,
                        river,
                        user,
                        service,
                        imap::SyncScope::Check,
                        false,
                        Some(ImapSyncTrigger::Scheduled),
                    )
                    .await
                    {
                        Ok((_, created)) => inserted += usize::from(created),
                        Err(error) => {
                            failure.get_or_insert(error);
                        }
                    }
                }
            }
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(inserted), Err)
}
