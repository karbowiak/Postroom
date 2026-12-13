use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use async_imap::{
    Session,
    imap_proto::{MailboxDatum, Response, Status},
};
use futures_util::StreamExt;
use riverqueue::Client;
use sqlx::SqlitePool;
use tokio::{
    task::JoinSet,
    time::{Instant, MissedTickBehavior, interval, sleep, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::{
    db::accounts,
    storage::Store,
    sync::{self, ImapSyncTrigger},
};

use super::{
    Service, active_users, service,
    transport::{COMMAND_TIMEOUT, Wire, examine, has_capability, login},
    view,
};

// The HTTP process can change view leases without waking the queue process.
const SCAN: Duration = Duration::from_secs(5);
const RENEW: Duration = Duration::from_secs(240);
const HEALTH: Duration = Duration::from_secs(15);
const COALESCE: Duration = Duration::from_millis(300);
const WAKE_INTERVAL: Duration = Duration::from_secs(2);

type Target = (i64, i64, Option<String>);

pub async fn supervise_idle(store: Store, queue: Client, stop: CancellationToken) {
    let mut tasks = JoinSet::new();
    let mut watches: HashMap<Target, (i64, tokio::task::AbortHandle)> = HashMap::new();
    let mut timer = interval(SCAN);
    timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = timer.tick() => {}
        }
        let scan = async {
            let users = active_users(&store).await?;
            let enabled: HashSet<_> = users.iter().copied().collect();
            watches.retain(|(user, _, _), (_, task)| {
                if enabled.contains(user) && !task.is_finished() {
                    true
                } else {
                    task.abort();
                    false
                }
            });
            for user in users {
                let result = async {
                    let mailbox = store.mailbox(user).await?;
                    view::targets(&mailbox.db).await
                }
                .await;
                let Ok(targets) = result else {
                    tracing::warn!(user_id = user, "Could not read IMAP watcher settings");
                    continue;
                };
                let current: HashMap<_, _> = targets
                    .into_iter()
                    .map(|(id, generation, wire)| ((user, id, wire), generation))
                    .collect();
                watches.retain(|key, (generation, task)| {
                    if key.0 != user || current.get(key) == Some(generation) {
                        true
                    } else {
                        task.abort();
                        false
                    }
                });
                for (target, generation) in current {
                    watches.entry(target.clone()).or_insert_with(|| {
                        let task =
                            tasks.spawn(watch(store.clone(), queue.clone(), target, generation));
                        (generation, task)
                    });
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! {
            _ = stop.cancelled() => break,
            result = scan => {
                if result.is_err() { tracing::warn!("Could not scan IMAP watcher settings"); }
            }
        }
        while tasks.try_join_next().is_some() {}
    }
    tasks.shutdown().await;
}

async fn watch(store: Store, queue: Client, (user, id, wire): Target, generation: i64) {
    let Ok(mailbox) = store.mailbox(user).await else {
        return;
    };
    let db = &mailbox.db;
    let mut retry = 1;
    loop {
        let Ok(Some(service)) = service(db, id).await else {
            return;
        };
        if service.generation != generation {
            return;
        }
        let started = Instant::now();
        match listen(&store, &queue, db, user, &service, wire.as_deref()).await {
            Ok(()) => {
                if wire.is_none() && transition(db, user, &service, "polling").await.is_err() {
                    return;
                }
                sleep(Duration::from_secs(300)).await;
            }
            Err(error) => {
                let failure = crate::logging::Failure::of(&error);
                tracing::debug!(user_id = user, service_id = id, %failure, "IMAP IDLE ended");
                if wire.is_none()
                    && transition(db, user, &service, "disconnected")
                        .await
                        .is_err()
                {
                    return;
                }
                if started.elapsed() > Duration::from_secs(30) {
                    retry = 1;
                }
                let jitter = crate::secrets::random_bytes::<2>()
                    .map_or(0, |bytes| u64::from(u16::from_le_bytes(bytes) % 500));
                sleep(Duration::from_millis((retry * 1000 + jitter).min(30_000))).await;
                retry = (retry * 2).min(30);
            }
        }
    }
}

async fn health(db: &SqlitePool, service: &Service, state: &str) -> Result<()> {
    if !accounts::set_idle_state(
        &mut *db.acquire().await?,
        service.id,
        service.generation,
        state,
    )
    .await?
    {
        bail!("IMAP watcher settings changed");
    }
    Ok(())
}

async fn transition(db: &SqlitePool, user_id: i64, service: &Service, state: &str) -> Result<()> {
    let previous = accounts::get(&mut *db.acquire().await?, service.id)
        .await?
        .and_then(|a| a.idle_state);
    health(db, service, state).await?;
    if previous.as_deref() != Some(state) {
        tracing::info!(
            user_id,
            service_id = service.id,
            state,
            "IMAP IDLE state changed"
        );
    }
    Ok(())
}

async fn listen(
    store: &Store,
    queue: &Client,
    db: &SqlitePool,
    user: i64,
    service: &Service,
    wire: Option<&str>,
) -> Result<()> {
    let password = service.password(store, user)?;
    let mut session = login(&service.connection, &password).await?;
    drop(password);
    if !has_capability(&mut session, "IDLE").await? {
        return Ok(());
    }
    let folder = wire.unwrap_or("INBOX");
    examine(&mut session, folder).await?;
    idle_session(store, queue, db, user, service, session, folder).await
}

/// Waits in IDLE on the selected `folder`, and queues a sync of that folder alone when the watch
/// starts and when the server reports a change in it. The Inbox's watcher also reports the
/// account's IDLE health.
pub(super) async fn idle_session(
    store: &Store,
    queue: &Client,
    db: &SqlitePool,
    user: i64,
    service: &Service,
    mut session: Session<impl Wire>,
    folder: &str,
) -> Result<()> {
    let inbox = folder == "INBOX";
    let mut next_wake = Some(Instant::now() + COALESCE);
    let mut wake_trigger = ImapSyncTrigger::WatchStart;
    let mut permitted_wake = Instant::now();
    let mut health_timer = interval(HEALTH);
    health_timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        let mut idle = session.idle();
        timeout(COMMAND_TIMEOUT, idle.init()).await??;
        if inbox {
            transition(db, user, service, "idle").await?;
        }
        let renewal = Instant::now() + RENEW;
        loop {
            tokio::select! {
                _ = sleep_until(renewal) => break,
                _ = health_timer.tick(), if inbox => health(db, service, "idle").await?,
                _ = sleep_until(next_wake.unwrap_or(renewal)), if next_wake.is_some() => {
                    sync::enqueue_watched_folder(store, queue, user, service.id, folder, wake_trigger).await?;
                    next_wake = None;
                    permitted_wake = Instant::now() + WAKE_INTERVAL;
                }
                response = idle.next() => {
                    let response = response.context("IMAP IDLE disconnected")??;
                    match response.parsed() {
                        Response::MailboxData(MailboxDatum::Exists(_)) | Response::Expunge(_)
                        | Response::Fetch(..) | Response::Vanished { .. } => {
                            next_wake.get_or_insert_with(|| (Instant::now() + COALESCE).max(permitted_wake));
                            wake_trigger = ImapSyncTrigger::Idle;
                        }
                        Response::Data { status: Status::Bye, .. } | Response::Done { .. } => {
                            bail!("IMAP IDLE ended");
                        }
                        _ => {}
                    }
                }
            }
        }
        session = timeout(COMMAND_TIMEOUT, idle.done()).await??;
    }
}
