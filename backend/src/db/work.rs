//! The per-user background work queue. Producers (sync, actions, drafts) add work for a target;
//! the module that owns a kind claims it, does it, and finishes or fails it. One row per kind and
//! target, so adding work that is already queued only moves it earlier.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection};

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, sqlx::Type, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(crate) enum Kind {
    /// Tag a message with the AI tagging model. Target `message:<id>`.
    Classify,
    /// Embed a message for semantic search. Target `message:<id>`.
    Embed,
    /// Pick an Inbox highlight for a message. Target `message:<id>`.
    Highlight,
    /// Write or remove a tag's IMAP keyword. Target `placement:<id>:tag:<id>`.
    Keyword,
    /// Mirror a draft to the account's Drafts folder. Target `draft:<id>`.
    Mirror,
    /// Notify the user's devices about a new message. Target `message:<id>`.
    Notify,
}

#[derive(Clone, Debug, FromRow)]
pub(crate) struct Work {
    pub id: i64,
    pub kind: Kind,
    pub target: String,
    pub generation: i64,
    pub attempts: i64,
}

/// Queue `kind` work for `target`, due at `due_at` (unix seconds). Work already queued for the
/// target keeps the earlier due time; failed or uncertain work is queued again. Running work is
/// left alone and keeps its lease.
pub(crate) async fn enqueue(
    conn: &mut SqliteConnection,
    kind: Kind,
    target: &str,
    generation: i64,
    due_at: i64,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO work(kind,target,generation,due_at) VALUES (?,?,?,?)
         ON CONFLICT(kind,target) DO UPDATE SET
           generation=excluded.generation,
           due_at=min(work.due_at,excluded.due_at),
           state='queued', attempts=0, error=NULL, updated_at=unixepoch()
         WHERE work.state<>'running'",
    )
    .bind(kind)
    .bind(target)
    .bind(generation)
    .bind(due_at)
    .execute(conn)
    .await?;
    Ok(())
}

/// The due items of `kind`, oldest due first: queued ones whose time came, and running ones whose
/// lease ran out. Each half reads its own partial index (`work_due`, `work_leased`) and stops at
/// the limit, so a claim under the write lock reads the rows it takes, not every row of its kind:
/// a backlog of 70,000 embeddings made each claim scan and sort them all.
macro_rules! due_work {
    ($kind:literal, $limit:literal) => {
        concat!(
            "SELECT id,due_at FROM (SELECT id,due_at FROM work WHERE kind=",
            $kind,
            " AND state='queued' AND due_at<=unixepoch() ORDER BY due_at,id LIMIT ",
            $limit,
            ") UNION ALL SELECT id,due_at FROM (SELECT id,due_at FROM work WHERE kind=",
            $kind,
            " AND state='running' AND lease_until<unixepoch() ORDER BY due_at,id LIMIT ",
            $limit,
            ")"
        )
    };
}
pub(crate) use due_work;

const CLAIM: &str = concat!(
    "UPDATE work SET state='running', lease=?1, lease_until=unixepoch()+?2,
       attempts=attempts+1, updated_at=unixepoch()
     WHERE id IN (SELECT id FROM (",
    due_work!("?3", "?4"),
    ") ORDER BY due_at,id LIMIT ?4)
     RETURNING id,kind,target,generation,attempts"
);

/// Lease up to `limit` due items of `kind` for `seconds`, oldest due first. Running items whose
/// lease ran out are taken again.
pub(crate) async fn claim(
    conn: &mut SqliteConnection,
    kind: Kind,
    limit: i64,
    seconds: i64,
) -> Result<Vec<Work>> {
    let lease = uuid::Uuid::new_v4().to_string();
    Ok(sqlx::query_as(CLAIM)
        .bind(&lease)
        .bind(seconds)
        .bind(kind)
        .bind(limit)
        .fetch_all(conn)
        .await?)
}

/// Whether `kind` has an item a claim would take now.
pub(crate) async fn due(conn: &mut SqliteConnection, kind: Kind) -> sqlx::Result<bool> {
    sqlx::query_scalar(concat!("SELECT EXISTS(", due_work!("?1", "1"), ")"))
        .bind(kind)
        .fetch_one(conn)
        .await
}

/// The work is done: remove it.
pub(crate) async fn finish(conn: &mut SqliteConnection, id: i64) -> Result<()> {
    sqlx::query("DELETE FROM work WHERE id=?")
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// The attempt failed: try again at `retry_at`, or keep it as failed (for Activity and a manual
/// retry) when `retry_at` is None.
pub(crate) async fn fail(
    conn: &mut SqliteConnection,
    id: i64,
    error: &str,
    retry_at: Option<i64>,
) -> Result<()> {
    sqlx::query(
        "UPDATE work SET state=CASE WHEN ? IS NULL THEN 'failed' ELSE 'queued' END,
           due_at=coalesce(?,due_at), error=?, lease=NULL, lease_until=NULL, updated_at=unixepoch()
         WHERE id=?",
    )
    .bind(retry_at)
    .bind(retry_at)
    .bind(error)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, schemars::JsonSchema)]
pub(crate) struct Counts {
    pub queued: i64,
    pub running: i64,
    pub failed: i64,
}

/// How much `kind` work waits, runs and failed.
pub(crate) async fn counts(conn: &mut SqliteConnection, kind: Kind) -> Result<Counts> {
    let (queued, running, failed): (i64, i64, i64) = sqlx::query_as(
        "SELECT coalesce(sum(state='queued'),0),coalesce(sum(state='running'),0),
                coalesce(sum(state IN ('failed','uncertain')),0)
         FROM work WHERE kind=?",
    )
    .bind(kind)
    .fetch_one(conn)
    .await?;
    Ok(Counts {
        queued,
        running,
        failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn work_is_queued_once_claimed_with_a_lease_and_finished_or_failed() -> Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        let mut conn = db.acquire().await?;
        enqueue(&mut conn, Kind::Embed, "message:1", 1, 0).await?;
        enqueue(&mut conn, Kind::Embed, "message:1", 1, 0).await?;
        enqueue(&mut conn, Kind::Embed, "message:2", 1, i64::MAX).await?;
        let claimed = claim(&mut conn, Kind::Embed, 10, 60).await?;
        assert_eq!(claimed.len(), 1);
        assert_eq!(
            (claimed[0].target.as_str(), claimed[0].attempts),
            ("message:1", 1)
        );
        assert!(claim(&mut conn, Kind::Embed, 10, 60).await?.is_empty());
        fail(&mut conn, claimed[0].id, "synthetic failure", None).await?;
        assert_eq!(
            counts(&mut conn, Kind::Embed).await?,
            Counts {
                queued: 1,
                running: 0,
                failed: 1
            }
        );
        enqueue(&mut conn, Kind::Embed, "message:1", 2, 0).await?;
        let again = claim(&mut conn, Kind::Embed, 10, 60).await?;
        assert_eq!((again.len(), again[0].generation), (1, 2));
        finish(&mut conn, again[0].id).await?;
        assert_eq!(counts(&mut conn, Kind::Embed).await?.failed, 0);
        Ok(())
    }

    #[tokio::test]
    async fn a_claim_reads_its_indexes_and_takes_back_expired_leases() -> Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        let mut conn = db.acquire().await?;
        // A backlog, an item whose lease ran out and one still leased.
        sqlx::raw_sql(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
             INSERT INTO work(kind,target,due_at) SELECT 'embed','message:'||i,i FROM n;
             INSERT INTO work(kind,target,state,due_at,lease,lease_until) VALUES
               ('embed','message:expired','running',0,'old',unixepoch()-1),
               ('embed','message:leased','running',0,'current',unixepoch()+60);
             ANALYZE;",
        )
        .execute(&mut *conn)
        .await?;
        // Under the write lock, the claim must not read every row of its kind and sort them.
        let plan: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(sqlx::AssertSqlSafe(format!("EXPLAIN QUERY PLAN {CLAIM}")))
                .bind("lease")
                .bind(60)
                .bind(Kind::Embed)
                .bind(3)
                .fetch_all(&mut *conn)
                .await?;
        let plan: Vec<String> = plan.into_iter().map(|row| row.3).collect();
        let plan = plan.join("\n");
        assert!(plan.contains("work_due"), "{plan}");
        assert!(plan.contains("work_leased"), "{plan}");
        assert!(!plan.contains("SCAN work"), "{plan}");
        let mut claimed: Vec<String> = claim(&mut conn, Kind::Embed, 3, 60)
            .await?
            .into_iter()
            .map(|work| work.target)
            .collect();
        claimed.sort();
        assert_eq!(claimed, ["message:1", "message:2", "message:expired"]);
        assert!(due(&mut conn, Kind::Embed).await?);
        assert!(!due(&mut conn, Kind::Notify).await?);
        Ok(())
    }

    #[tokio::test]
    async fn the_inbox_migration_drops_queued_tagging_and_highlights_outside_the_inbox()
    -> Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        sqlx::raw_sql(
            "INSERT INTO accounts(id,type,label,created_at) VALUES(1,'mail','fixture',0);
            INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES
                (1,1,'INBOX','Inbox','inbox',1),(2,1,'Archive','Archive','archive',1);
            INSERT INTO messages(id,identity,size,body_cached)
                VALUES(1,'inbox',1,1),(2,'archive',1,1),(3,'running',1,1);
            INSERT INTO placements(message_id,folder_id,uid_validity,uid)
                VALUES(1,1,1,1),(2,2,1,2),(3,2,1,3);
            INSERT INTO work(kind,target,state) VALUES
                ('classify','message:1','queued'),('highlight','message:1','queued'),
                ('classify','message:2','queued'),('highlight','message:2','queued'),
                ('embed','message:2','queued'),('classify','message:3','running');",
        )
        .execute(&db)
        .await?;
        // Queued tagging and highlights of archived mail go; the Inbox's, embeddings and a
        // claimed item stay.
        sqlx::raw_sql(include_str!("../../migrations/user/0002_inbox_ai_work.sql"))
            .execute(&db)
            .await?;
        let left: Vec<(String, String)> =
            sqlx::query_as("SELECT kind,target FROM work ORDER BY kind,target")
                .fetch_all(&db)
                .await?;
        assert_eq!(
            left,
            [
                ("classify".into(), "message:1".into()),
                ("classify".into(), "message:3".into()),
                ("embed".into(), "message:2".into()),
                ("highlight".into(), "message:1".into()),
            ]
        );
        Ok(())
    }
}
