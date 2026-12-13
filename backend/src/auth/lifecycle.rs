use anyhow::Result;
use riverqueue::Client;

use super::*;
use crate::{dav, imap, search_ai, sync};

pub(crate) async fn recover_purges(store: &Store) -> Result<()> {
    let users: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM users WHERE purge_requested_at IS NOT NULL ORDER BY purge_requested_at, id",
    )
    .fetch_all(&store.server)
    .await?;
    let mut failure = None;
    for user in users {
        if let Err(error) = store.purge_mailbox(user).await {
            failure.get_or_insert(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

pub(super) async fn record_sign_in(
    db: &mut SqliteConnection,
    user: i64,
    session_id: &str,
) -> Result<(), ApiError> {
    sqlx::query("UPDATE users SET pending_sign_in_session = ?2 WHERE id = ?1")
        .bind(user)
        .bind(session_id)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(())
}

pub(super) fn kick_sign_in(state: Server, user: i64) {
    tokio::spawn(async move {
        let result = async {
            let session_id: Option<String> =
                sqlx::query_scalar("SELECT pending_sign_in_session FROM users WHERE id = ? AND pending_sign_in_session IS NOT NULL")
                    .bind(user)
                    .fetch_optional(&state.store.server)
                    .await?;
            if let Some(session_id) = session_id {
                enqueue_sign_in(&state.store, &state.queue, user, &session_id).await?;
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if result.is_err() {
            tracing::warn!(user_id = user, "Could not schedule sign-in background work");
        }
    });
}

pub(crate) async fn recover_sign_ins(store: &Store, queue: &Client) -> Result<()> {
    let pending: Vec<(i64, String)> =
        sqlx::query_as("SELECT id, pending_sign_in_session FROM users WHERE pending_sign_in_session IS NOT NULL ORDER BY id")
            .fetch_all(&store.server)
            .await?;
    let mut failure = None;
    for (user, session_id) in pending {
        if let Err(error) = enqueue_sign_in(store, queue, user, &session_id).await {
            failure.get_or_insert(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

async fn enqueue_sign_in(store: &Store, queue: &Client, user: i64, session_id: &str) -> Result<()> {
    if let Some(_mailbox) = store.existing_mailbox(user).await?
        && imap::active_user(store, user).await?
    {
        // Keep the mailbox lease across scheduling. Each queue entry is
        // deduplicated by its normal enqueue path.
        let (mail, dav, embeddings, classifications) = tokio::join!(
            sync::enqueue_configured(store, queue, user),
            dav::enqueue_configured(store, queue, user),
            search_ai::enqueue_for_user(store, queue, user),
            search_ai::classifier::enqueue_for_user(store, queue, user),
        );
        mail?;
        dav?;
        embeddings?;
        classifications?;
    }
    sqlx::query("UPDATE users SET pending_sign_in_session = NULL WHERE id = ? AND pending_sign_in_session = ?")
        .bind(user)
        .bind(session_id)
        .execute(&store.server)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn purge_waits_for_a_mailbox_pool_owned_by_another_store() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().to_owned()).await?;
        let worker = Store::open(directory.path().to_owned()).await?;
        let mut tx = store.server.begin().await?;
        let user = insert_account(
            &mut tx,
            "member@example.test",
            "",
            DUMMY_HASH,
            Role::User,
            now(),
        )
        .await?;
        tx.commit().await?;

        let file = directory
            .path()
            .join("users")
            .join(user.to_string())
            .join("postroom.sqlite");
        let pool = worker.mailbox(user).await?.db.clone();
        let mut tx = store.server.begin().await?;
        sqlx::query("UPDATE users SET disabled_at=coalesce(disabled_at, ?2), purge_requested_at=?2, pending_sign_in_session=NULL WHERE id=?1")
            .bind(user)
            .bind(now())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;

        recover_purges(&store).await?;
        assert!(file.is_file());
        assert!(worker.mailbox(user).await.is_err());
        assert!(store.mailbox(user).await.is_err());
        let marker: i64 = sqlx::query_scalar("SELECT 1").fetch_one(&pool).await?;
        assert_eq!(marker, 1);
        pool.close().await;
        drop(pool);

        recover_purges(&store).await?;
        assert!(!file.exists());
        assert!(worker.mailbox(user).await.is_err());
        assert!(!file.exists());
        Ok(())
    }
}
