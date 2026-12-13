use std::time::Duration;

use anyhow::{Context, Result};
use riverqueue::Client;
use tokio::time::{MissedTickBehavior, interval};
use tokio_util::sync::CancellationToken;

use crate::{
    auth, cli::Console, dav, imap, logging::Failure, mail_grouped::highlights, outbox, push,
    search_ai, storage::Store, sync,
};

const HOURLY: i64 = 3600;
const LIVE_EVENT_HISTORY: i64 = 10_000;

pub async fn run(store: Store, queue: Client, shutdown: CancellationToken, console: Console) {
    let mut ticks = interval(Duration::from_secs(60));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    // Keep the notification cadence shorter than the classification hold and device leases.
    let mut notifications = interval(Duration::from_secs(3));
    notifications.set_missed_tick_behavior(MissedTickBehavior::Skip);
    console.info("cron", "Scheduler ready · every minute");
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = ticks.tick() => {
                // The log names each failure's category, never its text (logging::Failure).
                if let Err(error) = schedule_jobs(&store, &queue, console).await {
                    console.error(format_args!("cron: {}", Failure::of(&error)));
                }
            }
            _ = notifications.tick() => {
                if push::schedule(&store).await.is_err() {
                    console.error("Could not schedule notifications");
                }
                if let Err(error) = dav::alarms::fire_all(&store).await {
                    console.error(format_args!("cron: event alerts: {}", Failure::of(&error)));
                }
            }
        }
    }
}

pub async fn run_once(store: &Store, queue: &Client, console: Console) -> Result<()> {
    let (jobs, notifications) =
        tokio::join!(schedule_jobs(store, queue, console), push::schedule(store));
    jobs?;
    notifications.context("schedule notifications")
}

async fn schedule_jobs(store: &Store, queue: &Client, console: Console) -> Result<()> {
    // A due backup goes to the queue whatever else fails. Settings → System shows one that is
    // late as missed.
    if let Err(error) = crate::backup::enqueue_due(store, queue).await {
        console.error(format_args!("cron: backups: {}", Failure::of(&error)));
    }
    // Expired data exports go, with their keys, within a minute of their expiry.
    let exports = crate::export::clean_up(store).await;
    let (
        imap,
        dav,
        outbox,
        embeddings,
        classifications,
        highlights,
        purges,
        sign_ins,
        maintenance,
        alarms,
    ) = tokio::join!(
        sync::enqueue_due(store, queue),
        dav::enqueue_due(store, queue),
        outbox::enqueue_due(store, queue),
        search_ai::enqueue_due(store, queue),
        search_ai::classifier::enqueue_due(store, queue),
        highlights::enqueue_due(store, queue),
        auth::recover_purges(store),
        auth::recover_sign_ins(store, queue),
        maintain(store, console),
        dav::alarms::refresh_all(store),
    );
    alarms.context("build the event alert schedules")?;
    console.info(
        "cron",
        format_args!(
            "Scheduled {} IMAP, {} DAV, {} outbox, {} embedding, {} classification and {} highlight jobs",
            imap.context("schedule IMAP jobs")?,
            dav.context("schedule DAV jobs")?,
            outbox.context("schedule outbox jobs")?,
            embeddings.context("schedule embedding jobs")?,
            classifications.context("schedule classification jobs")?,
            highlights.context("schedule highlight jobs")?,
        ),
    );
    purges.context("recover account purges")?;
    sign_ins.context("recover sign-in jobs")?;
    exports.context("clean up data exports")?;
    maintenance
}

async fn maintain(store: &Store, console: Console) -> Result<()> {
    let maintenance_due: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS(SELECT 1 FROM maintenance WHERE task='optimize' AND completed_at>unixepoch()-?)",
    )
    .bind(HOURLY)
    .fetch_one(&store.server)
    .await?;
    if maintenance_due {
        auth::prune(store, auth::now()).await?;
        for user in imap::active_users(store).await? {
            if let Some(mailbox) = store.existing_mailbox(user).await? {
                imap::purge_orphans(&mailbox.db).await?;
                sqlx::query(
                    "DELETE FROM live_events WHERE id <= (SELECT MAX(id)-? FROM live_events)",
                )
                .bind(LIVE_EVENT_HISTORY)
                .execute(&mailbox.db)
                .await?;
                // Mailboxes grow between opens; keep the planner's statistics current.
                crate::storage::optimize(&mailbox.db).await?;
            }
        }
        crate::storage::optimize(&store.server).await?;
        sqlx::query(
            "INSERT INTO maintenance(task,completed_at) VALUES ('optimize',unixepoch())
             ON CONFLICT(task) DO UPDATE SET completed_at=excluded.completed_at",
        )
        .execute(&store.server)
        .await?;
        console.success("cron", "SQLite maintenance complete");
    } else {
        console.info("cron", "Maintenance up to date");
    }
    Ok(())
}
