use anyhow::Result;
use riverqueue::{Client, database::begin_sqlite_write};
use sqlx::{QueryBuilder, SqliteConnection, SqlitePool};

use super::{ClassifierSettings, ClassifyJob, insert_job, read_settings};
use crate::{
    db::{
        configuration::{self, Area},
        work::Kind,
    },
    search_ai::queue,
    storage::Store,
};

const NOTIFICATION_HOLD_MS: i64 = 30_000;

pub(crate) async fn enqueue_for_user(store: &Store, client: &Client, user: i64) -> Result<usize> {
    let Some(mailbox) = store.existing_mailbox(user).await? else {
        return Ok(0);
    };
    if !queue::due(&mut *mailbox.db.acquire().await?, Kind::Classify).await? {
        return Ok(0);
    }
    let mut tx = begin_sqlite_write(&store.server).await?;
    let job = insert_job(client, &mut tx, &ClassifyJob { user_id: user }, 2).await?;
    tx.commit().await?;
    Ok(usize::from(!job.unique_skipped_as_duplicate))
}

pub(crate) async fn enqueue_due(store: &Store, queue: &Client) -> Result<usize> {
    let mut scheduled = 0;
    let mut failure = None;
    // The worker's fast mailbox poll runs independently of cron. Sync only inserts
    // work rows, so also wake the two other consumers after each import.
    for user in crate::imap::active_users(store).await? {
        let (tagging, embedding, highlights) = tokio::join!(
            enqueue_for_user(store, queue, user),
            crate::search_ai::enqueue_for_user(store, queue, user),
            crate::mail_grouped::highlights::enqueue_for_user(store, queue, user)
        );
        for result in [
            tagging,
            embedding.map(usize::from),
            highlights.map(usize::from),
        ] {
            match result {
                Ok(count) => scheduled += count,
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
    }
    failure.map_or(Ok(scheduled), Err)
}

/// Which arrivals [`held_arrivals`] considers.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum HoldScope {
    /// Only arrivals whose message is still in the Inbox.
    Inbox,
    /// Arrivals in any folder.
    AnyFolder,
}

/// Message IDs of new arrivals held back while their automatic classification is due.
/// A notify item marks a genuine arrival. Historical imports and manual reclassification never hold mail.
pub(crate) async fn held_arrivals(
    mailbox: &mut SqliteConnection,
    _queue: &SqlitePool,
    _user: i64,
    at: i64,
    scope: HoldScope,
) -> Result<Vec<i64>> {
    if !read_settings(mailbox).await?.enabled {
        return Ok(Vec::new());
    }
    let generation = configuration::generation(mailbox, ClassifierSettings::PREFIX).await?;
    let mut query = QueryBuilder::new(
        "SELECT m.id FROM work n JOIN work w ON w.target=n.target AND w.kind='classify'
         JOIN messages m ON m.id=CAST(substr(n.target,9) AS INTEGER)
         WHERE n.kind='notify' AND n.target='message:'||m.id AND n.state IN ('queued','running')
           AND w.state IN ('queued','running') AND EXISTS(SELECT 1 FROM tags)
           AND n.created_at > ",
    );
    query
        .push_bind((at - NOTIFICATION_HOLD_MS) / 1000)
        .push(" AND m.classified_generation IS NOT ")
        .push_bind(generation)
        .push(" AND ")
        .push(queue::ELIGIBLE);
    if scope == HoldScope::Inbox {
        query.push(" AND EXISTS(SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id WHERE p.message_id=m.id
            AND coalesce(f.role_override,f.role,lower(f.path))='inbox' AND p.deleted=0 AND p.junk=0 AND p.draft=0)");
    }
    Ok(query
        .push(" ORDER BY m.id")
        .build_query_scalar()
        .fetch_all(mailbox)
        .await?)
}
