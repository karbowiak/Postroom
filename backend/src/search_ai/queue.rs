//! Lease and eligibility checks shared by the mailbox workers.
use crate::db::work::{self, Kind};
use anyhow::Result;
use riverqueue::database::begin_sqlite_write;
use sqlx::{SqliteConnection, SqlitePool};

// One usable copy suffices. Exclude nested junk folders even when only their parent has a role.
macro_rules! eligible {
    () => {
        "m.body_cached=1 AND m.size BETWEEN 0 AND 10485760
    AND EXISTS (SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id
        WHERE p.message_id=m.id AND f.uid_validity=p.uid_validity AND f.selectable=1 AND p.junk=0 AND p.deleted=0 AND p.draft=0
        AND NOT EXISTS (SELECT 1 FROM folders j WHERE j.account_id=f.account_id
            AND coalesce(j.role_override,j.role)='junk'
            AND (j.id=f.id OR instr(f.path,j.path||coalesce(j.delimiter,'/'))=1)))"
    };
}
pub(super) use eligible;
pub(super) const ELIGIBLE: &str = eligible!();

// The same rule as `eligible!` over a whole mailbox: the usable copies are found once, not per
// message. Use it for counts and sums over every message, `eligible!` for one message.
macro_rules! eligible_set {
    () => {
        "m.body_cached=1 AND m.size BETWEEN 0 AND 10485760
    AND m.id IN (SELECT p.message_id FROM placements p JOIN folders f ON f.id=p.folder_id
        WHERE f.uid_validity=p.uid_validity AND f.selectable=1 AND p.junk=0 AND p.deleted=0 AND p.draft=0
        AND NOT EXISTS (SELECT 1 FROM folders j WHERE j.account_id=f.account_id
            AND coalesce(j.role_override,j.role)='junk'
            AND (j.id=f.id OR instr(f.path,j.path||coalesce(j.delimiter,'/'))=1)))"
    };
}
pub(super) use eligible_set;

/// Queues AI tagging and highlights for message `message` when its copy in folder `folder` is in
/// the Inbox. Both run on Inbox mail only, as it arrives there or moves there: sync calls this for
/// each copy it saves, a mail action for a copy it moves. Embeddings cover all mail (search).
pub(crate) async fn queue_inbox(
    conn: &mut SqliteConnection,
    message: i64,
    folder: i64,
) -> Result<()> {
    let inbox: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM folders f
         WHERE f.id=? AND coalesce(f.role_override,f.role,lower(f.path))='inbox')",
    )
    .bind(folder)
    .fetch_one(&mut *conn)
    .await?;
    if !inbox {
        return Ok(());
    }
    let target = format!("message:{message}");
    let now = jiff::Timestamp::now().as_second();
    for (kind, prefix) in [
        (Kind::Classify, "ai.tagging"),
        (Kind::Highlight, "ai.highlights"),
    ] {
        let generation = crate::db::configuration::generation(&mut *conn, prefix).await?;
        work::enqueue(&mut *conn, kind, &target, generation, now).await?;
    }
    Ok(())
}

pub(crate) async fn due(conn: &mut SqliteConnection, kind: Kind) -> sqlx::Result<bool> {
    work::due(conn, kind).await
}

/// The lease token distinguishes an expired claim from its replacement.
pub(crate) struct Claim {
    pub item: work::Work,
    lease: String,
}

impl Claim {
    pub(crate) fn message(&self) -> Option<i64> {
        self.item.target.strip_prefix("message:")?.parse().ok()
    }

    pub(crate) async fn current(&self, conn: &mut SqliteConnection) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM work WHERE id=? AND kind=? AND lease=? AND state='running')",
        )
        .bind(self.item.id)
        .bind(self.item.kind)
        .bind(&self.lease)
        .fetch_one(conn).await
    }

    /// Call inside the same write transaction as the result.
    pub(crate) async fn finish(&self, conn: &mut SqliteConnection) -> Result<()> {
        if self.current(conn).await? {
            work::finish(conn, self.item.id).await?;
        }
        Ok(())
    }

    pub(crate) async fn retry(
        &self,
        conn: &mut SqliteConnection,
        reason: &str,
        at: Option<i64>,
    ) -> Result<()> {
        if self.current(conn).await? {
            work::fail(conn, self.item.id, reason, at).await?;
        }
        Ok(())
    }

    pub(crate) async fn reschedule(
        &self,
        conn: &mut SqliteConnection,
        generation: i64,
    ) -> Result<()> {
        if self.current(conn).await? {
            work::finish(conn, self.item.id).await?;
            work::enqueue(conn, self.item.kind, &self.item.target, generation, 0).await?;
        }
        Ok(())
    }
}

pub(crate) async fn claim(db: &SqlitePool, kind: Kind, limit: i64) -> Result<Vec<Claim>> {
    // Workers poll every few seconds, and most polls find nothing due: they take no write lock.
    if !work::due(&mut *db.acquire().await?, kind).await? {
        return Ok(Vec::new());
    }
    let mut tx = begin_sqlite_write(db).await?;
    let items = work::claim(&mut tx, kind, limit, 240).await?;
    let Some(first) = items.first() else {
        return Ok(Vec::new());
    };
    // db::work generates one lease token per batch.
    let lease: String = sqlx::query_scalar("SELECT lease FROM work WHERE id=?")
        .bind(first.id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(items
        .into_iter()
        .map(|item| Claim {
            item,
            lease: lease.clone(),
        })
        .collect())
}

/// Queue a rebuild in a single statement. Running workers recheck the generation before saving.
pub(crate) async fn rebuild(
    conn: &mut SqliteConnection,
    kind: Kind,
    generation: i64,
) -> sqlx::Result<u64> {
    Ok(sqlx::query(
        "INSERT INTO work(kind,target,generation,due_at)
        SELECT ?,'message:'||id,?,unixepoch() FROM messages WHERE body_cached=1 AND orphaned_at IS NULL
        ORDER BY sent_at DESC,id DESC
        ON CONFLICT(kind,target) DO UPDATE SET generation=excluded.generation,
            state='queued',attempts=0,error=NULL,due_at=excluded.due_at,updated_at=unixepoch()
        WHERE work.state<>'running'",
    )
    .bind(kind)
    .bind(generation)
    .execute(conn)
    .await?
    .rows_affected())
}

/// A disabled model never needs the newly synced items. Changes to model settings
/// serialize with this write so a concurrent enable cannot lose a freshly rebuilt queue.
pub(super) async fn skip_disabled(conn: &mut SqliteConnection, kind: Kind) -> Result<bool> {
    // One statement for the batch, not a claim and a delete for each item.
    let released = sqlx::query(concat!(
        "DELETE FROM work WHERE id IN (SELECT id FROM (",
        crate::db::work::due_work!("?1", "?2"),
        ") ORDER BY due_at,id LIMIT ?2)"
    ))
    .bind(kind)
    .bind(512)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if released > 0 && kind == Kind::Classify {
        crate::live::publish(&mut *conn, crate::live::Topic::Mail).await?;
    }
    Ok(due(conn, kind).await?)
}
