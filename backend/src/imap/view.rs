use anyhow::Result;
use sqlx::SqlitePool;

const LEASE_SECONDS: i64 = 45;
const MAX_FOLDER_TARGETS: i64 = 3;

/// Register one selectable folder for an authenticated live peer. With no
/// service specified, use the first service that has the folder. The user's tenant database is the authorization
/// scope, and BEGIN IMMEDIATE serializes the cap across HTTP requests.
pub(crate) async fn set_view_interest(
    db: &SqlitePool,
    peer: &str,
    folder: &str,
    service: Option<i64>,
) -> Result<bool> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM folder_watches WHERE expires_at<=unixepoch()")
        .execute(&mut *tx)
        .await?;
    let target: Option<(i64, String)> = sqlx::query_as(
        "SELECT id,path FROM folders
         WHERE selectable=1 AND (? IS NULL OR account_id=?)
           AND (name=? OR path=? OR (path='INBOX' AND lower(?)='inbox'))
         ORDER BY account_id, (name=?) DESC, id LIMIT 1",
    )
    .bind(service)
    .bind(service)
    .bind(folder)
    .bind(folder)
    .bind(folder)
    .bind(folder)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, wire)) = target else {
        return Ok(false);
    };
    if wire == "INBOX" {
        sqlx::query("DELETE FROM folder_watches WHERE peer=?")
            .bind(peer)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(true);
    }

    let accepted: bool = sqlx::query_scalar(
        "SELECT COALESCE(MAX(i.folder_id=?),0) OR COUNT(DISTINCT i.folder_id)<?
         FROM folder_watches i JOIN folders f ON f.id=i.folder_id
         WHERE i.peer<>? AND i.expires_at>unixepoch() AND f.selectable=1",
    )
    .bind(id)
    .bind(MAX_FOLDER_TARGETS)
    .bind(peer)
    .fetch_one(&mut *tx)
    .await?;
    if !accepted {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO folder_watches(peer,folder_id,expires_at) VALUES (?,?,unixepoch()+?)
         ON CONFLICT(peer) DO UPDATE SET folder_id=excluded.folder_id,expires_at=excluded.expires_at",
    )
    .bind(peer)
    .bind(id)
    .bind(LEASE_SECONDS)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

pub(crate) async fn refresh_view_interest(db: &SqlitePool, peer: &str) -> Result<()> {
    sqlx::query(
        "UPDATE folder_watches SET expires_at=unixepoch()+?
         WHERE peer=? AND expires_at>unixepoch()",
    )
    .bind(LEASE_SECONDS)
    .bind(peer)
    .execute(db)
    .await?;
    Ok(())
}

pub(crate) async fn clear_view_interest(db: &SqlitePool, peer: &str) -> Result<()> {
    sqlx::query("DELETE FROM folder_watches WHERE peer=?")
        .bind(peer)
        .execute(db)
        .await?;
    Ok(())
}

/// The Inbox and Junk are always watched: new mail lands in them. Share each extra selected
/// mailbox among all peers and release it after the last peer leaves or its lease expires.
pub(super) async fn targets(db: &SqlitePool) -> Result<Vec<(i64, i64, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT id,generation,NULL FROM accounts WHERE type='mail'
         UNION
         SELECT s.id,s.generation,f.path FROM folders f
         JOIN accounts s ON s.id=f.account_id AND s.type='mail'
         WHERE f.selectable=1 AND f.role='junk' AND f.path<>'INBOX'
         UNION
         SELECT s.id,s.generation,f.path
         FROM folder_watches i
         JOIN folders f ON f.id=i.folder_id
         JOIN accounts s ON s.id=f.account_id AND s.type='mail'
         WHERE f.selectable=1 AND i.expires_at>unixepoch()",
    )
    .fetch_all(db)
    .await?)
}
