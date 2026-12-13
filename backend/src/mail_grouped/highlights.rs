mod candidates;
mod enrichment;
mod extract;
mod message_text;
mod practical;
pub(crate) mod settings;
#[cfg(test)]
mod tests;
mod tracking;

use std::time::Duration;

use anyhow::Result;
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, JobState, UniqueOpts, WorkContext, WorkOutcome, Worker,
    WorkerTimeout, Workers, database::begin_sqlite_write,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, SqlitePool, types::Json as SqlJson};

use crate::{
    db::{
        configuration::{self, Area},
        work::Kind,
    },
    search_ai::queue,
    storage::Store,
};

pub(crate) use candidates::Descriptor as CandidateDescriptor;
pub(super) use extract::MailHighlight;
use extract::{CALENDAR_BYTES, DocumentRow, TEXT_CHARS, facts};
pub(crate) use message_text::Excerpt as HighlightExcerpt;

pub(super) const REVISION: i64 = 3;
pub(crate) const MAX_ATTEMPTS: i32 = 5;
const BATCH_SIZE: i64 = 8;

// Current accepted classifications can change independently of the cached message.
pub(super) const CLASSIFIED_SENSITIVE: &str =
    "EXISTS(SELECT 1 FROM message_tags a JOIN tags t ON t.id=a.tag_id
        WHERE a.message_id=s.id AND a.state='accepted'
          AND lower(trim(t.name)) IN ('security','health','medical','finance','financial','billing'))";

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "mail_highlights")]
struct HighlightJob {
    user_id: i64,
}

struct HighlightWorker(Store);

pub(crate) fn register_worker(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(crate::logging::Logged(HighlightWorker(store)))?;
    Ok(())
}

pub(crate) async fn has_pending(db: &mut SqliteConnection) -> sqlx::Result<bool> {
    queue::due(db, Kind::Highlight).await
}

async fn pending(db: &SqlitePool) -> sqlx::Result<bool> {
    has_pending(&mut *db.acquire().await?).await
}

pub(crate) async fn enqueue_for_user(store: &Store, client: &Client, user_id: i64) -> Result<bool> {
    let Some(mailbox) = store.existing_mailbox(user_id).await? else {
        return Ok(false);
    };
    if !pending(&mailbox.db).await? {
        return Ok(false);
    }
    let mut tx = begin_sqlite_write(&store.server).await?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM job_runs r JOIN river_job j ON j.id=r.job_id
         WHERE r.user_id=?1 AND j.kind='mail_highlights'
           AND j.state IN ('available','pending','retryable','running','scheduled')
           AND CASE WHEN json_valid(j.args,9) THEN json_extract(j.args,'$.user_id')=?1 END)",
    )
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    // No mailbox read here: one would wait for a mailbox connection while this holds the
    // server's write lock. A job that finds the work already done ends at once.
    if active {
        return Ok(false);
    }
    let inserted = client
        .insert(HighlightJob { user_id })
        .opts(
            InsertOpts::default()
                .with_max_attempts(MAX_ATTEMPTS)
                .with_unique(UniqueOpts::new().with_by_args(true).with_by_state([
                    JobState::Available,
                    JobState::Pending,
                    JobState::Retryable,
                    JobState::Running,
                    JobState::Scheduled,
                ])),
        )
        .tx(&mut tx)
        .await?;
    sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?) ON CONFLICT(job_id) DO NOTHING")
        .bind(inserted.id())
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(!inserted.unique_skipped_as_duplicate)
}

/// Cron's pass: Inbox mail that missed its work first (queue_unread_inbox), then the job.
pub(crate) async fn enqueue_due(store: &Store, client: &Client) -> Result<usize> {
    let mut scheduled = 0;
    let mut failure = None;
    for user in crate::imap::active_users(store).await? {
        let result = async {
            if let Some(mailbox) = store.existing_mailbox(user).await? {
                queue_unread_inbox(&mailbox.db).await?;
            }
            enqueue_for_user(store, client, user).await
        };
        match result.await {
            Ok(inserted) => scheduled += usize::from(inserted),
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(scheduled), Err)
}

impl Worker<HighlightJob> for HighlightWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<HighlightJob>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(190))
    }

    async fn work(&self, ctx: WorkContext, job: Job<HighlightJob>) -> Result<WorkOutcome> {
        let user = job.args.user_id;
        if !crate::imap::active_user(&self.0, user).await? {
            return Ok(WorkOutcome::Complete);
        }
        let Some(mailbox) = self.0.existing_mailbox(user).await? else {
            return Ok(WorkOutcome::Complete);
        };
        let db = &mailbox.db;
        tokio::select! {
            result = process_batch(&self.0,user,db)=>result?,
            () = ctx.cancellation_token().cancelled() => return Ok(WorkOutcome::Snooze(Duration::from_secs(1))),
        }
        if pending(db).await? {
            Ok(WorkOutcome::Snooze(Duration::from_secs(1)))
        } else {
            Ok(WorkOutcome::Complete)
        }
    }
}

const INBOX: &str = "s.body_cached=1 AND s.size BETWEEN 0 AND 10485760 AND EXISTS(
    SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id
    WHERE p.message_id=s.id AND f.uid_validity=p.uid_validity AND f.selectable=1 AND p.draft=0 AND p.deleted=0 AND p.junk=0
    AND coalesce(f.role_override,f.role,lower(f.path))='inbox')";

/// The Inbox's messages `s`, found from the Inbox's copies. A mailbox holds tens of thousands of
/// messages and its Inbox a few dozen, so CROSS JOIN keeps the folders first and no message
/// outside the Inbox is read (`INBOX` from the messages side took seconds every minute).
const INBOX_MAIL: &str = " FROM folders f
    CROSS JOIN placements p ON p.folder_id=f.id AND p.uid_validity=f.uid_validity
    JOIN messages s ON s.id=p.message_id
    WHERE f.selectable=1 AND coalesce(f.role_override,f.role,lower(f.path))='inbox'
      AND p.draft=0 AND p.deleted=0 AND p.junk=0
      AND s.body_cached=1 AND s.size BETWEEN 0 AND 10485760 AND s.orphaned_at IS NULL";

/// Queues the Inbox's mail at `generation`, newest first: the only mail the worker reads.
pub(super) async fn rebuild(conn: &mut SqliteConnection, generation: i64) -> sqlx::Result<u64> {
    let mut sql =
        sqlx::QueryBuilder::new("INSERT INTO work(kind,target,generation,due_at) SELECT DISTINCT ");
    sql.push_bind(Kind::Highlight)
        .push(",'message:'||s.id,")
        .push_bind(generation)
        .push(",unixepoch()")
        .push(INBOX_MAIL)
        .push(
            " ORDER BY s.sent_at DESC,s.id DESC
            ON CONFLICT(kind,target) DO UPDATE SET generation=excluded.generation,
                state='queued',attempts=0,error=NULL,due_at=excluded.due_at,updated_at=unixepoch()
            WHERE work.state<>'running'",
        );
    Ok(sql.build().execute(conn).await?.rows_affected())
}

/// Queues Inbox mail the worker has not read at this extractor revision: a catch-up for mail that
/// reached the Inbox some other way (a folder that became the Inbox, mail from before this ran).
async fn queue_unread_inbox(db: &SqlitePool) -> Result<()> {
    let unread = |sql: &mut sqlx::QueryBuilder<sqlx::Sqlite>| {
        sql.push(INBOX_MAIL)
            .push(
                " AND NOT EXISTS(SELECT 1 FROM highlights h WHERE h.message_id=s.id
                AND h.extractor_revision=",
            )
            .push_bind(REVISION)
            .push(")");
    };
    // Read first: the write lock is taken only when there is mail to queue.
    let mut probe = sqlx::QueryBuilder::new("SELECT EXISTS(SELECT 1");
    unread(&mut probe);
    probe.push(")");
    if !probe.build_query_scalar::<bool>().fetch_one(db).await? {
        return Ok(());
    }
    let mut tx = begin_sqlite_write(db).await?;
    let generation =
        configuration::generation(&mut tx, settings::HighlightSettings::PREFIX).await?;
    let mut sql =
        sqlx::QueryBuilder::new("INSERT INTO work(kind,target,generation,due_at) SELECT DISTINCT ");
    sql.push_bind(Kind::Highlight)
        .push(",'message:'||s.id,")
        .push_bind(generation)
        .push(",unixepoch()");
    unread(&mut sql);
    sql.push(" ORDER BY s.sent_at DESC,s.id DESC ON CONFLICT(kind,target) DO NOTHING");
    sql.build().execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Drops queued work for mail outside the Inbox in one statement. `local` would finish each
/// without reading it, a batch at a time, while new Inbox mail waited behind them.
async fn drop_outside_inbox(db: &SqlitePool) -> Result<()> {
    let outside = |sql: &mut sqlx::QueryBuilder<sqlx::Sqlite>| {
        sql.push(" FROM work WHERE kind=")
            .push_bind(Kind::Highlight)
            .push(
                " AND state='queued' AND NOT EXISTS(SELECT 1 FROM messages s
                WHERE s.id=CAST(substr(work.target,9) AS INTEGER) AND ",
            )
            .push(INBOX)
            .push(")");
    };
    // Read first, as every pass runs this: the write lock is taken only when there is work to drop.
    let mut probe = sqlx::QueryBuilder::new("SELECT EXISTS(SELECT 1");
    outside(&mut probe);
    probe.push(")");
    if !probe.build_query_scalar::<bool>().fetch_one(db).await? {
        return Ok(());
    }
    let mut sql = sqlx::QueryBuilder::new("DELETE");
    outside(&mut sql);
    let mut tx = begin_sqlite_write(db).await?;
    sql.build().execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

#[derive(FromRow)]
struct Source {
    id: i64,
    subject: String,
    text: String,
}

async fn read_source(conn: &mut SqliteConnection, id: i64) -> sqlx::Result<Option<Source>> {
    let mut sql = sqlx::QueryBuilder::new(
        "SELECT s.id,
        CASE WHEN instr(s.subject,char(0))=0 THEN substr(s.subject,1,4096) ELSE char(0) END AS subject,
        CASE WHEN instr(s.text,char(0))=0 THEN substr(s.text,1,?) ELSE char(0) END AS text
        FROM messages s WHERE s.id=? AND ",
    );
    sql.push(INBOX);
    sql.build_query_as()
        .bind(TEXT_CHARS as i64 + 1)
        .bind(id)
        .fetch_optional(conn)
        .await
}

async fn local(db: &SqlitePool, claim: &queue::Claim) -> Result<Option<Source>> {
    // Read the message and its attachments in one snapshot without the write lock, which other
    // writers of the mailbox would wait for.
    let mut tx = db.begin().await?;
    let message = claim.message().unwrap_or_default();
    let Some(source) = read_source(&mut tx, message).await? else {
        tx.commit().await?;
        let mut tx = begin_sqlite_write(db).await?;
        // Mail that reached the Inbox since the read goes round again: its queued work is this
        // running claim.
        if read_source(&mut tx, message).await?.is_some() {
            claim.reschedule(&mut tx, claim.item.generation).await?;
        } else {
            claim.finish(&mut tx).await?;
        }
        tx.commit().await?;
        return Ok(None);
    };
    let documents: Vec<DocumentRow> = sqlx::query_as(
        "WITH metadata AS (
                SELECT coalesce(substr(filename,1,181),'attachment') AS filename,
                       lower(content_type) AS mime,length(data) AS size,part AS part_index
                FROM attachments WHERE message_id=? AND inline=0 AND part BETWEEN 0 AND 999999
             )
             SELECT filename,mime,size,part_index,count(*) OVER () AS count FROM metadata
             WHERE instr(mime,'/') BETWEEN 2 AND 49
               AND substr(mime,1,instr(mime,'/')-1) NOT GLOB '*[^a-z0-9+.-]*'
               AND length(substr(mime,instr(mime,'/')+1)) BETWEEN 1 AND 48
               AND substr(mime,instr(mime,'/')+1) NOT GLOB '*[^a-z0-9+.-]*'
             ORDER BY part_index LIMIT 3",
    )
    .bind(source.id)
    .fetch_all(&mut *tx)
    .await?;
    let calendars: Vec<(i64, Vec<u8>)> = sqlx::query_as(
            "SELECT part,data FROM attachments
             WHERE message_id=? AND part BETWEEN 0 AND 62499 AND length(data) BETWEEN 1 AND ?
               AND (content_type='text/calendar' COLLATE NOCASE OR substr(filename,-4)='.ics' COLLATE NOCASE)
             ORDER BY part LIMIT 4",
        )
        .bind(source.id)
        .bind(CALENDAR_BYTES as i64)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    let (source, facts) = tokio::task::spawn_blocking(move || {
        let facts = facts(&source.subject, &source.text, documents, calendars);
        (source, facts)
    })
    .await?;
    let mut tx = begin_sqlite_write(db).await?;
    if !claim.current(&mut tx).await? {
        return Ok(None);
    }
    if !source.current(&mut tx).await? {
        claim.reschedule(&mut tx, claim.item.generation).await?;
        tx.commit().await?;
        return Ok(None);
    }
    let changed = sqlx::query(
        "INSERT INTO highlights(message_id,extractor_revision,facts) VALUES (?,?,?)
        ON CONFLICT(message_id) DO UPDATE SET extractor_revision=excluded.extractor_revision,
        facts=excluded.facts,model_generation=NULL,model_facts=NULL,attempts=0,retry_at=NULL
        WHERE highlights.extractor_revision<>excluded.extractor_revision OR highlights.facts<>excluded.facts",
    )
    .bind(source.id)
    .bind(REVISION)
    .bind(SqlJson(&facts)).execute(&mut *tx)
    .await?
    .rows_affected();
    if changed != 0 && !facts.is_empty() {
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
    }
    tx.commit().await?;
    Ok(Some(source))
}

impl Source {
    async fn current(&self, conn: &mut SqliteConnection) -> sqlx::Result<bool> {
        Ok(read_source(conn, self.id)
            .await?
            .is_some_and(|s| s.subject == self.subject && s.text == self.text))
    }
}

async fn process_batch(store: &Store, user: i64, db: &SqlitePool) -> Result<()> {
    drop_outside_inbox(db).await?;
    for claim in queue::claim(db, Kind::Highlight, BATCH_SIZE).await? {
        if let Some(source) = local(db, &claim).await? {
            enrichment::process(store, user, db, &claim, &source).await?;
        }
    }
    Ok(())
}
