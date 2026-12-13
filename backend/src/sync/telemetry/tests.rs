use anyhow::{Result, anyhow};
use riverqueue::Client;

use super::*;
use crate::{imap::SyncStats, storage::Store, sync::enqueue_watched_folder};

async fn claimed(
    db: &SqlitePool,
    queue: &Client,
    id: i64,
    number: i32,
    time: &str,
) -> Result<Job<SyncImap>> {
    sqlx::query("UPDATE river_job SET state='running',attempt=?,attempted_at=? WHERE id=?")
        .bind(number)
        .bind(time)
        .bind(id)
        .execute(db)
        .await?;
    let row = queue.jobs().get(id).await?;
    Ok(Job::new(row.decode_args()?, row))
}

#[tokio::test]
async fn telemetry_fences_reclaims_and_keeps_original_trigger_until_job_retention() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path().into()).await?;
    let db = &store.server;
    for name in ["one", "two"] {
        let user = store.provision(name).await?;
        let mailbox = store.mailbox(user).await?;
        let id = crate::db::accounts::insert(
            &mut *mailbox.db.acquire().await?,
            &store,
            user,
            crate::db::accounts::NewAccount {
                kind: Some(crate::db::accounts::Kind::Mail),
                label: "Synthetic",
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(id, 1);
    }
    let queue = Client::builder(db.clone()).build()?;
    let watched = |user, trigger| enqueue_watched_folder(&store, &queue, user, 1, "INBOX", trigger);
    let id = watched(1, ImapSyncTrigger::WatchStart).await?;
    assert_eq!(watched(1, ImapSyncTrigger::Idle).await?, id);
    let other = watched(2, ImapSyncTrigger::Idle).await?;
    assert_ne!(other, id);

    let old = claimed(db, &queue, id, 1, "2026-01-02 03:04:05.001").await?;
    record_result(db, &old, &Ok(ImapResult::Deferred)).await?;
    let claim = claimed(db, &queue, id, 1, "2026-01-02 03:04:06.001").await?;
    let rows = imap_sync_progress(db, 1, &[id, other]).await?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].id, id);
    assert_eq!(rows[0].state(), Some(JobState::Running));
    assert!(
        rows[0].outcome.is_none(),
        "a snoozed claim must stay fenced"
    );
    assert_eq!(rows[1].id, other);
    assert!(
        rows[1].state().is_none(),
        "another tenant's job must stay hidden"
    );
    record_result(db, &claim, &Err(anyhow!("private provider detail"))).await?;
    let stats = || {
        ImapResult::Succeeded(SyncStats {
            folders_discovered: 5,
            folders_synced: 3,
            messages_remote: 22,
            messages_imported: 11,
            every_folder: true,
        })
    };
    record_result(db, &old, &Ok(stats())).await?;
    let mut wrong_owner = claim.clone();
    wrong_owner.args.user_id = 2;
    record_result(db, &wrong_owner, &Ok(stats())).await?;
    let evidence: (String, String, i32, Option<i64>) = sqlx::query_as(
        "SELECT trigger,outcome,attempt,messages_imported FROM job_runs WHERE job_id=?",
    )
    .bind(id)
    .fetch_one(db)
    .await?;
    assert_eq!(evidence, ("watch_start".into(), "failed".into(), 1, None));

    let retry = claimed(db, &queue, id, 2, "2026-01-02 03:04:07.001").await?;
    record_result(db, &retry, &Ok(stats())).await?;
    record_result(db, &claim, &Err(anyhow!("old failure"))).await?;
    let evidence: (String, i32, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT outcome,attempt,folders_discovered,folders_synced,messages_remote,messages_imported
         FROM job_runs WHERE job_id=?",
    )
    .bind(id)
    .fetch_one(db)
    .await?;
    assert_eq!(evidence, ("succeeded".into(), 2, 5, 3, 22, 11));
    sqlx::query(
        "UPDATE river_job SET state='completed',finalized_at='2026-01-02 03:04:08.001' WHERE id=?",
    )
    .bind(id)
    .execute(db)
    .await?;
    let rows = imap_sync_progress(db, 1, &[id]).await?;
    let confirmed = &rows[0];
    assert_eq!(confirmed.state(), Some(JobState::Completed));
    assert!(matches!(
        confirmed.outcome,
        Some(ImapSyncOutcome::Succeeded)
    ));
    assert_eq!(confirmed.messages_imported, Some(11));

    sqlx::query("DELETE FROM river_job WHERE id=?")
        .bind(id)
        .execute(db)
        .await?;
    let retained: Vec<i64> = sqlx::query_scalar("SELECT job_id FROM job_runs")
        .fetch_all(db)
        .await?;
    assert_eq!(retained, vec![other]);
    Ok(())
}
