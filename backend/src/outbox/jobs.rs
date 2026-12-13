use std::time::Duration;

use anyhow::{Context, Result};
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers,
    jiff::Timestamp,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool, types::Json};
use uuid::Uuid;

use crate::{
    api::{ApiError, Server},
    db::accounts,
    imap, live,
    storage::Store,
};

use super::{
    bad, compose, conflict,
    drafts::{self, Draft, Fields},
    mime, settings,
    smtp::{self, Submission},
};

#[cfg(test)]
#[path = "job_tests.rs"]
mod tests;

const SEND_LEASE_MS: i64 = 180_000;
const FILE_LEASE_MS: i64 = 90_000;
const UNCERTAIN: &str =
    "Submission was interrupted. Check delivery before composing a replacement.";

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "mail_outbox")]
struct OutboxJob {
    user_id: i64,
    draft_id: String,
    dispatch_id: String,
}

#[derive(FromRow)]
struct Pending {
    #[sqlx(rename = "account_id")]
    mail_account_id: Option<i64>,
    #[sqlx(rename = "fields")]
    data: Json<Fields>,
    message_id: String,
    sender: String,
    send_at: i64,
    account_generation: i64,
    sent_folder: String,
    file_attempts: i64,
    append_unconfirmed: bool,
}

pub(super) async fn queue(
    server: &Server,
    db: &SqlitePool,
    user: i64,
    id: &str,
    revision: i64,
) -> Result<Draft, ApiError> {
    queue_draft(server, db, user, id, revision, None).await
}

pub(crate) async fn queue_reviewed(
    server: &Server,
    db: &SqlitePool,
    user: i64,
    id: &str,
    revision: i64,
    approved: &Fields,
) -> Result<Draft, ApiError> {
    queue_draft(server, db, user, id, revision, Some(approved)).await
}

async fn queue_draft(
    server: &Server,
    db: &SqlitePool,
    user: i64,
    id: &str,
    revision: i64,
    approved: Option<&Fields>,
) -> Result<Draft, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let row = drafts::row(&mut tx, id).await?;
    if row.revision != revision {
        return Err(conflict(
            "The draft changed. Save the latest revision before sending.",
        ));
    }
    if approved.is_some_and(|fields| fields != &row.data.0) {
        return Err(conflict(
            "The draft differs from the approved send payload.",
        ));
    }
    if row.state != "draft" {
        tx.commit().await.map_err(ApiError::internal)?;
        return drafts::read(db, id).await;
    }
    row.data.recipients()?;
    let account = row
        .mail_account_id
        .ok_or_else(|| bad("Choose an SMTP sending account."))?;
    let sending = accounts::get(&mut tx, account)
        .await
        .map_err(ApiError::internal)?
        .filter(|a| {
            a.kind == accounts::Kind::Mail
                && a.smtp_secret.is_some()
                && a.smtp_host.is_some()
                && a.smtp_security.is_some()
                && a.smtp_port.is_some()
                && a.smtp_username.is_some()
        })
        .ok_or_else(|| conflict("Configure or reverify SMTP for this account first."))?;
    let generation = sending.generation;
    let sender = sending.email.unwrap_or_default();
    if !drafts::address(&sender) {
        return Err(bad(
            "The sending account does not have a valid email address.",
        ));
    }
    let folder: String = sqlx::query_scalar(
        "SELECT path FROM folders WHERE account_id=? AND coalesce(role_override,role)='sent' AND selectable=1 ORDER BY role_override IS NULL,id LIMIT 1",
    ).bind(account).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?
        .ok_or_else(|| conflict("Synchronize the sending account and configure its Sent folder first."))?;
    let dispatch = Uuid::new_v4().to_string();
    let delay = compose::compose(&mut tx).await?.send_delay * 1000;
    let send_at: i64 = sqlx::query_scalar(
        "UPDATE drafts SET state='queued',dispatch_id=?,send_at=CAST(unixepoch('subsec')*1000 AS INTEGER)+?,
           sender=?,account_generation=?,sent_folder=?,error=NULL,
           updated_at=unixepoch('subsec')*1000 WHERE id=? RETURNING send_at",
    ).bind(&dispatch).bind(delay).bind(sender).bind(generation)
        .bind(folder).bind(id).fetch_one(&mut *tx).await.map_err(ApiError::internal)?;
    crate::live::publish(&mut *tx, crate::live::Topic::Mail)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;

    // The tenant commit is authoritative. Cron dispatches it again if the
    // server queue is temporarily unavailable or the API exits after commit.
    let job = OutboxJob {
        user_id: user,
        draft_id: id.to_owned(),
        dispatch_id: dispatch,
    };
    if enqueue_one(&server.store, &server.queue, job, send_at)
        .await
        .is_err()
    {
        tracing::warn!(user_id = user, "Outbox wake failed");
    }
    drafts::read(db, id).await
}

pub(crate) async fn cancel(
    db: &SqlitePool,
    id: &str,
    revision: Option<i64>,
) -> Result<Draft, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let row = drafts::row(&mut tx, id).await?;
    if row.state != "queued" || revision.is_some_and(|revision| row.revision != revision) {
        return Err(conflict(
            "The draft changed or submission has already started.",
        ));
    }
    // A previous send HTTP request or River job cannot queue the draft again.
    sqlx::query(
        "UPDATE drafts SET state='draft',revision=revision+1,send_at=NULL,dispatch_id=NULL,
           updated_at=unixepoch('subsec')*1000 WHERE id=?",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    super::followup::mirror::edited(&mut tx, id)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    drafts::read(db, id).await
}

pub(super) fn register_workers(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(crate::logging::Logged(OutboxWorker { store }))?;
    Ok(())
}

async fn enqueue_one(store: &Store, river: &Client, job: OutboxJob, at: i64) -> Result<bool> {
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM river_job WHERE kind='mail_outbox'
           AND state IN ('available','scheduled','running','retryable','pending')
           AND json_extract(args,'$.user_id')=? AND json_extract(args,'$.draft_id')=?
           AND json_extract(args,'$.dispatch_id')=?)",
    )
    .bind(job.user_id)
    .bind(&job.draft_id)
    .bind(&job.dispatch_id)
    .fetch_one(&mut *tx)
    .await?;
    if !pending {
        let user = job.user_id;
        let result = river
            .insert(job)
            .opts(
                InsertOpts::default()
                    .with_scheduled_at(Timestamp::from_millisecond(at)?)
                    .with_max_attempts(3),
            )
            .tx(&mut tx)
            .await?;
        sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?)")
            .bind(result.id())
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(!pending)
}

pub(super) async fn enqueue_due(store: &Store, river: &Client) -> Result<usize> {
    let mut total = 0;
    let mut failure = None;
    for user in imap::active_users(store).await? {
        match dispatch_user(store, river, user).await {
            Ok(count) => total += count,
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(total), Err)
}

async fn dispatch_user(store: &Store, river: &Client, user: i64) -> Result<usize> {
    let mailbox = store.mailbox(user).await?;
    let db = &mailbox.db;
    let interrupted=sqlx::query(
        "UPDATE drafts SET state='uncertain',error=?,lease_id=NULL,lease_until=NULL,
           updated_at=unixepoch('subsec')*1000 WHERE state='sending' AND lease_until<=unixepoch('subsec')*1000",
    ).bind(UNCERTAIN).execute(db).await?;
    if interrupted.rows_affected() > 0 {
        live::publish(db, live::Topic::Mail).await?;
    }
    let due: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT id,dispatch_id,send_at AS at FROM drafts WHERE state='queued' AND send_at<=unixepoch('subsec')*1000
         UNION ALL SELECT id,dispatch_id,file_at FROM drafts WHERE state='sent-unfiled'
           AND file_at<=unixepoch('subsec')*1000 AND (lease_until IS NULL OR lease_until<=unixepoch('subsec')*1000)
         ORDER BY at LIMIT 20",
    ).fetch_all(db).await?;
    let mut inserted = 0;
    for (draft_id, dispatch_id, at) in due {
        inserted += usize::from(
            enqueue_one(
                store,
                river,
                OutboxJob {
                    user_id: user,
                    draft_id,
                    dispatch_id,
                },
                at,
            )
            .await?,
        );
    }
    Ok(inserted + usize::from(super::followup::enqueue(store, river, user, db).await?))
}

struct OutboxWorker {
    store: Store,
}

impl Worker<OutboxJob> for OutboxWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<OutboxJob>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(240))
    }

    async fn work(&self, ctx: WorkContext, job: Job<OutboxJob>) -> Result<WorkOutcome> {
        tokio::select! {
            _ = ctx.cancellation_token().cancelled() => Ok(WorkOutcome::Snooze(Duration::from_secs(2))),
            result = process(&self.store, &job.args) => result.map(|()| WorkOutcome::Complete),
        }
    }
}

async fn process(store: &Store, job: &OutboxJob) -> Result<()> {
    if !imap::active_user(store, job.user_id).await? {
        return Ok(());
    }
    let mailbox = store.mailbox(job.user_id).await?;
    let db = &mailbox.db;
    let lease = Uuid::new_v4().to_string();
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let pending: Option<Pending> = sqlx::query_as(
        "UPDATE drafts SET state='sending',lease_id=?,lease_until=unixepoch('subsec')*1000+?,
           updated_at=unixepoch('subsec')*1000 WHERE id=? AND dispatch_id=? AND state='queued'
           AND send_at<=unixepoch('subsec')*1000 RETURNING *",
    )
    .bind(&lease)
    .bind(SEND_LEASE_MS)
    .bind(&job.draft_id)
    .bind(&job.dispatch_id)
    .fetch_optional(&mut *tx)
    .await?;
    if pending.is_some() {
        live::publish(&mut *tx, live::Topic::Mail).await?;
    }
    tx.commit().await?;
    if let Some(pending) = pending {
        let submission = submit(store, db, job, &lease, &pending).await;
        // Each outcome is fixed text; the SMTP server's replies and the addresses stay out.
        match &submission {
            Submission::Accepted { rejected } => {
                tracing::info!(rejected_recipients = rejected.len(), "Mail submitted");
            }
            Submission::Rejected(reason) => {
                tracing::warn!(failure = %reason, "Mail submission rejected");
            }
            Submission::Uncertain => tracing::warn!("Mail submission unconfirmed"),
        }
        finish_submission(db, job, &lease, submission).await?;
    }
    file_due(store, db, job, &lease).await
}

async fn submit(
    store: &Store,
    db: &SqlitePool,
    job: &OutboxJob,
    lease: &str,
    pending: &Pending,
) -> Submission {
    let Some(account) = pending.mail_account_id else {
        return Submission::Rejected("The sending account was removed.");
    };
    let Ok(Some(settings)) = settings::saved(db, account).await else {
        return Submission::Rejected("SMTP is unavailable for this account.");
    };
    if settings.generation != pending.account_generation
        || !authorized(store, db, job, lease, "sending").await
    {
        return Submission::Rejected(
            "The sending account changed. Review the draft before sending.",
        );
    }
    let Ok(credentials) = settings.credentials(store, job.user_id, account) else {
        return Submission::Rejected("Could not read the sending account credentials.");
    };
    let (Ok(recipients), Ok(files)) = (
        pending.data.recipients(),
        drafts::files(db, &job.draft_id, &pending.data).await,
    ) else {
        return Submission::Rejected("The draft or its attachments could not be prepared.");
    };
    let wire = mime::message(
        &job.draft_id,
        &pending.message_id,
        &pending.sender,
        pending.send_at,
        &pending.data,
        &files,
        false,
    );
    smtp::submit(&credentials, &pending.sender, &recipients, &wire, || {
        authorized(store, db, job, lease, "sending")
    })
    .await
}

async fn authorized(
    store: &Store,
    db: &SqlitePool,
    job: &OutboxJob,
    lease: &str,
    phase: &str,
) -> bool {
    if !imap::active_user(store, job.user_id).await.unwrap_or(false) {
        return false;
    }
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM drafts d JOIN accounts i ON d.account_id=i.id
           AND d.account_generation=i.generation AND i.type='mail'
           WHERE d.id=? AND d.dispatch_id=? AND d.state=? AND d.lease_id=?
           AND d.lease_until>unixepoch('subsec')*1000
           AND (d.state='sent-unfiled' OR i.smtp_secret IS NOT NULL))",
    )
    .bind(&job.draft_id)
    .bind(&job.dispatch_id)
    .bind(phase)
    .bind(lease)
    .fetch_one(db)
    .await
    .unwrap_or(false)
}

async fn finish_submission(
    db: &SqlitePool,
    job: &OutboxJob,
    lease: &str,
    submission: Submission,
) -> Result<()> {
    let (state, error, partial) = match submission {
        Submission::Accepted { rejected } => {
            let warning = (!rejected.is_empty()).then(|| {
                format!(
                    "Sent to accepted recipients. Delivery was rejected for: {}.",
                    rejected.join(", ")
                )
            });
            ("sent-unfiled", None, warning)
        }
        Submission::Rejected(reason) => ("draft", Some(reason), None),
        Submission::Uncertain => ("uncertain", Some(UNCERTAIN), None),
    };
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let changed=sqlx::query(
        "UPDATE drafts SET state=?,error=?,warning=coalesce(?,warning),lease_id=NULL,lease_until=NULL,
           reply_due_at=CASE WHEN ?='sent-unfiled' AND reply_placement_id IS NOT NULL THEN unixepoch() END,
           file_at=CASE WHEN ?='sent-unfiled' THEN unixepoch('subsec')*1000 END,
           revision=revision+(?='draft'),send_at=CASE WHEN ?='draft' THEN NULL ELSE send_at END,
           updated_at=unixepoch('subsec')*1000
         WHERE id=? AND dispatch_id=? AND lease_id=? AND state='sending'",
    ).bind(state).bind(error).bind(partial).bind(state).bind(state).bind(state).bind(state)
        .bind(&job.draft_id).bind(&job.dispatch_id).bind(lease).execute(&mut *tx).await?;
    if changed.rows_affected() == 1 {
        super::followup::mirror::edited(&mut tx, &job.draft_id).await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn file_due(store: &Store, db: &SqlitePool, job: &OutboxJob, lease: &str) -> Result<()> {
    let pending: Option<Pending> = sqlx::query_as(
        "UPDATE drafts SET lease_id=?,lease_until=unixepoch('subsec')*1000+?,file_attempts=file_attempts+1
         WHERE id=? AND dispatch_id=? AND state='sent-unfiled' AND file_at<=unixepoch('subsec')*1000
         AND (lease_until IS NULL OR lease_until<=unixepoch('subsec')*1000) RETURNING *",
    ).bind(lease).bind(FILE_LEASE_MS).bind(&job.draft_id).bind(&job.dispatch_id).fetch_optional(db).await?;
    let Some(pending) = pending else {
        return Ok(());
    };
    let result = tokio::time::timeout(
        Duration::from_secs(65),
        file_sent(store, db, job, lease, &pending),
    )
    .await;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    if matches!(result, Ok(Ok(()))) {
        sqlx::query(
            "UPDATE drafts SET state='sent',error=NULL,lease_id=NULL,lease_until=NULL,file_at=NULL,
             updated_at=unixepoch('subsec')*1000 WHERE id=? AND dispatch_id=? AND lease_id=? AND state='sent-unfiled'",
        ).bind(&job.draft_id).bind(&job.dispatch_id).bind(lease).execute(&mut *tx).await?;
    } else {
        let delay = 15_000 * (1_i64 << pending.file_attempts.clamp(1, 8));
        sqlx::query(
            "UPDATE drafts SET error=CASE WHEN append_unconfirmed=1 THEN
               'Mail was submitted. Sent filing could not be confirmed. Checking the Sent folder.'
               ELSE 'Mail was submitted. Saving its Sent copy is pending.' END,
             lease_id=NULL,lease_until=NULL,file_at=unixepoch('subsec')*1000+?,
             updated_at=unixepoch('subsec')*1000 WHERE id=? AND dispatch_id=? AND lease_id=? AND state='sent-unfiled'",
        ).bind(delay).bind(&job.draft_id).bind(&job.dispatch_id).bind(lease).execute(&mut *tx).await?;
    }
    live::publish(&mut *tx, live::Topic::Mail).await?;
    tx.commit().await?;
    Ok(())
}

async fn file_sent(
    store: &Store,
    db: &SqlitePool,
    job: &OutboxJob,
    lease: &str,
    pending: &Pending,
) -> Result<()> {
    let account = pending
        .mail_account_id
        .context("sending account was removed")?;
    let _guard = imap::wait_service_lock(store, job.user_id, account, imap::INTERACTIVE_LOCK_WAIT)
        .await?
        .context("sending account busy")?;
    let mut session =
        imap::login_at(store, db, job.user_id, account, pending.account_generation).await?;
    file_on_session(store, db, job, lease, pending, &mut session).await
}

async fn file_on_session(
    store: &Store,
    db: &SqlitePool,
    job: &OutboxJob,
    lease: &str,
    pending: &Pending,
    session: &mut async_imap::Session<impl imap::transport::Wire>,
) -> Result<()> {
    imap::transport::examine(session, &pending.sent_folder).await?;
    let existing = imap::transport::search(
        session,
        &format!("HEADER Message-ID \"{}\"", pending.message_id),
    )
    .await?;
    if !existing.is_empty() {
        return Ok(());
    }
    // A crash between persisting an APPEND intent and reading its reply is
    // recoverable by lookup. A missing search result is insufficient proof
    // to repeat an ambiguous APPEND on a provider with delayed indexing.
    anyhow::ensure!(
        !pending.append_unconfirmed,
        "awaiting confirmation of Sent copy"
    );
    anyhow::ensure!(
        authorized(store, db, job, lease, "sent-unfiled").await,
        "filing account changed"
    );
    let files = drafts::files(db, &job.draft_id, &pending.data).await?;
    let wire = mime::message(
        &job.draft_id,
        &pending.message_id,
        &pending.sender,
        pending.send_at,
        &pending.data,
        &files,
        true,
    );
    let marked = sqlx::query(
        "UPDATE drafts SET append_unconfirmed=1 WHERE id=? AND dispatch_id=? AND lease_id=? AND state='sent-unfiled'
         AND lease_until>unixepoch('subsec')*1000 AND EXISTS(
           SELECT 1 FROM accounts i JOIN folders f ON i.id=f.account_id
           WHERE i.id=drafts.account_id AND i.generation=drafts.account_generation AND f.path=drafts.sent_folder
             AND f.selectable AND coalesce(f.role_override,f.role)='sent')",
    ).bind(&job.draft_id).bind(&job.dispatch_id).bind(lease).execute(db).await?.rows_affected();
    anyhow::ensure!(marked == 1, "filing lease was lost");
    let result = session
        .append(&pending.sent_folder, Some("(\\Seen)"), None, wire)
        .await;
    use async_imap::error::Error;
    if matches!(
        result,
        Err(Error::Bad(_) | Error::No(_) | Error::Validate(_) | Error::Append)
    ) {
        sqlx::query(
            "UPDATE drafts SET append_unconfirmed=0 WHERE id=? AND dispatch_id=? AND lease_id=? AND state='sent-unfiled'",
        ).bind(&job.draft_id).bind(&job.dispatch_id).bind(lease).execute(db).await?;
    }
    Ok(result?)
}
