use std::{collections::BTreeMap, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use riverqueue::{Client, JobState};
use tokio::time::{Instant, sleep_until, timeout_at};

use crate::{
    cli::{AddMailAccountArgs, Console, MailScope, MailSyncArgs, read_password},
    imap,
    storage::{Mailbox, Store},
    sync::{self, ImapSyncOutcome, ImapSyncProgress},
};

async fn user_id(store: &Store, email: &str) -> Result<i64> {
    sqlx::query_scalar(
        "SELECT id FROM users WHERE email=? AND disabled_at IS NULL AND purge_requested_at IS NULL",
    )
    .bind(email.trim())
    .fetch_optional(&store.server)
    .await?
    .context("No active Postroom user has that email address.")
}

async fn mailbox(store: &Store, scope: &MailScope) -> Result<(i64, Arc<Mailbox>)> {
    let user = user_id(store, &scope.user).await?;
    let mailbox = store.mailbox(user).await?;
    if let Some(account) = scope.account {
        let exists = crate::db::accounts::get(&mut *mailbox.db.acquire().await?, account)
            .await?
            .is_some_and(|a| a.kind == crate::db::accounts::Kind::Mail);
        ensure!(exists, "No IMAP account {account} exists for this user.");
    }
    Ok((user, mailbox))
}

pub async fn add_account(store: &Store, args: AddMailAccountArgs, console: Console) -> Result<()> {
    let user = user_id(store, &args.user).await?;
    let password = read_password(args.password_file.as_deref(), "IMAP password: ").await?;
    let settings = imap::Setup {
        provider: args.provider,
        label: args.label,
        email: args.email,
        server: args.host,
        port: args.port,
        security: args.security,
        user: args.username,
        password: Some(password),
    }
    .validate()?;
    let password = settings
        .password
        .as_deref()
        .context("Enter the IMAP password.")?;
    console.info("imap", "Verifying TLS and opening Inbox");
    imap::verify(&settings.connection, password)
        .await
        .map_err(|_| anyhow::anyhow!("Could not verify the IMAP login and open Inbox over TLS."))?;
    let mailbox = store.mailbox(user).await?;
    let queue = Client::builder(store.server.clone()).build()?;
    let account = imap::create(store, &mailbox.db, user, &settings, password).await?;
    console.success(
        "imap",
        format_args!("Connected account {account} for user {user}"),
    );
    let job = sync::enqueue_service(store, &queue, user, account)
        .await
        .context("Account saved. Run mail:sync to retry scheduling the initial sync.")?;
    console.success(
        "queue",
        format_args!("Scheduled sync job {job} for IMAP account {account}"),
    );
    Ok(())
}

pub async fn accounts(store: &Store, email: &str) -> Result<()> {
    let user = user_id(store, email).await?;
    let mailbox = store.mailbox(user).await?;
    let accounts = imap::summaries(&mut *mailbox.db.acquire().await?).await?;
    if accounts.is_empty() {
        println!("No IMAP accounts.");
        return Ok(());
    }
    println!("{:>5}  {:<17}  {:<34}  Server", "ID", "Status", "Account");
    for account in accounts {
        let status = match (
            account.sync_error.is_some(),
            account.idle_state.as_deref(),
            account.last_synced_at,
        ) {
            (true, _, _) => "Sync error",
            (_, Some("idle"), _) => "IDLE connected",
            (_, Some("polling"), _) => "Polling",
            (_, _, Some(_)) => "Synced",
            _ => "Waiting for sync",
        };
        let name = if account.label.is_empty() {
            &account.username
        } else {
            &account.label
        };
        println!(
            "{:>5}  {status:<17}  {:<34}  {}:{}",
            account.id,
            terminal_text(name, 34),
            account.host,
            account.port
        );
    }
    Ok(())
}

pub async fn enqueue(store: &Store, args: MailSyncArgs, console: Console) -> Result<()> {
    let (user, _) = mailbox(store, &args.scope).await?;
    let queue = Client::builder(store.server.clone()).build()?;
    let jobs = if args.wait {
        sync::enqueue_waiting(store, &queue, user, args.scope.account).await?
    } else if let Some(account) = args.scope.account {
        vec![sync::enqueue_service(store, &queue, user, account).await?]
    } else {
        sync::enqueue_configured(store, &queue, user).await?
    };
    ensure!(!jobs.is_empty(), "No IMAP accounts are configured.");
    if args.wait {
        return wait_for_jobs(
            store,
            user,
            jobs,
            Duration::from_secs(args.timeout),
            console,
        )
        .await;
    }
    for job in jobs {
        console.success("queue", format_args!("Scheduled sync job {job}"));
    }
    Ok(())
}

async fn wait_for_jobs(
    store: &Store,
    user: i64,
    jobs: Vec<i64>,
    timeout: Duration,
    console: Console,
) -> Result<()> {
    let deadline = Instant::now() + timeout;
    let mut pending = BTreeMap::<i64, Option<(&str, i32)>>::new();
    for id in jobs {
        if pending.insert(id, None).is_none() {
            console.info("sync", format_args!("Waiting for IMAP sync job {id}"));
        }
    }
    let mut failed = 0;
    while !pending.is_empty() && Instant::now() < deadline {
        let ids = pending.keys().copied().collect::<Vec<_>>();
        let Ok(progress) = timeout_at(
            deadline,
            sync::imap_sync_progress(&store.server, user, &ids),
        )
        .await
        else {
            break;
        };
        let progress =
            progress.map_err(|_| anyhow::anyhow!("Could not read IMAP sync results."))?;
        for job in progress {
            let id = job.id;
            match job.state() {
                Some(
                    state @ (JobState::Available
                    | JobState::Pending
                    | JobState::Scheduled
                    | JobState::Retryable
                    | JobState::Running),
                ) => {
                    // River can mark short retries as available with a future schedule.
                    let status = if state == JobState::Retryable
                        || (state != JobState::Running
                            && matches!(job.outcome, Some(ImapSyncOutcome::Failed)))
                    {
                        "waiting to retry"
                    } else {
                        state.as_str()
                    };
                    if let Some(previous) = pending.get_mut(&id)
                        && *previous != Some((status, job.attempt))
                    {
                        if job.attempt > 0 {
                            console.info(
                                "sync",
                                format_args!(
                                    "Job {id} {status} · attempt {}/{}",
                                    job.attempt, job.max_attempts
                                ),
                            );
                        } else {
                            console.info("sync", format_args!("Job {id} {status}"));
                        }
                        *previous = Some((status, job.attempt));
                    }
                    continue;
                }
                Some(JobState::Completed)
                    if matches!(job.outcome, Some(ImapSyncOutcome::Succeeded)) =>
                {
                    report_success(console, &job);
                }
                state => {
                    let verdict = match (state, job.outcome) {
                        (Some(JobState::Discarded), _) => "failed (retries exhausted)",
                        (Some(JobState::Cancelled), _) => "cancelled",
                        (Some(JobState::Completed), Some(ImapSyncOutcome::Skipped)) => "skipped",
                        _ => "unconfirmed",
                    };
                    console.error(format_args!("IMAP sync job {id} {verdict}"));
                    failed += 1;
                }
            }
            pending.remove(&id);
        }
        if !pending.is_empty() {
            sleep_until((Instant::now() + Duration::from_millis(250)).min(deadline)).await;
        }
    }
    if !pending.is_empty() {
        for id in pending.keys() {
            console.error(format_args!("Timed out waiting for IMAP sync job {id}"));
        }
        anyhow::bail!(
            "IMAP sync did not finish within {} seconds.",
            timeout.as_secs()
        );
    }
    ensure!(failed == 0, "{failed} IMAP sync job(s) did not succeed.");
    Ok(())
}

fn report_success(console: Console, job: &ImapSyncProgress) {
    let mut details = String::new();
    match (job.folders_synced, job.folders_discovered) {
        (Some(synced), Some(discovered)) => {
            details.push_str(&format!(" · {synced}/{discovered} folders synced"))
        }
        (Some(synced), None) => details.push_str(&format!(" · {synced} folders synced")),
        (None, Some(discovered)) => {
            details.push_str(&format!(" · {discovered} folders discovered"))
        }
        (None, None) => {}
    }
    if let Some(imported) = job.messages_imported {
        let unit = if imported == 1 { "message" } else { "messages" };
        details.push_str(&format!(" · {imported} {unit} imported"));
    }
    console.success("sync", format_args!("Job {} completed{details}", job.id));
}

pub async fn messages(store: &Store, scope: MailScope, limit: u32) -> Result<()> {
    let (_, mailbox) = mailbox(store, &scope).await?;
    let messages: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT m.id,m.from_address,m.subject FROM messages m
         WHERE EXISTS (SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id
          WHERE p.message_id=m.id AND (? IS NULL OR f.account_id=?))
         ORDER BY m.sent_at DESC,m.id DESC LIMIT ?",
    )
    .bind(scope.account)
    .bind(scope.account)
    .bind(limit)
    .fetch_all(&mailbox.db)
    .await?;
    if messages.is_empty() {
        println!("No indexed messages.");
        return Ok(());
    }
    println!("{:>6}  {:<28}  Subject", "ID", "From");
    for (id, from, subject) in messages {
        println!(
            "{id:>6}  {:<28}  {}",
            terminal_text(&from, 28),
            terminal_text(&subject, 82)
        );
    }
    Ok(())
}

fn terminal_text(value: &str, width: usize) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_control())
        .take(width)
        .collect()
}
