use sqlx::{FromRow, SqliteConnection, SqlitePool, types::Json};

use super::{ImportedKey, KeyList, MAX_ADDRESSES, PublicKeyView, bad, missing};
use crate::{
    api::ApiError,
    db::accounts,
    live::{self, Topic},
};

const MAX_KEYS: i64 = 64;

#[derive(FromRow)]
pub(super) struct StoredKey {
    pub fingerprint: String,
    pub public_key: Vec<u8>,
    pub emails: Json<Vec<String>>,
}

pub(super) async fn list(db: &SqlitePool, service: i64) -> Result<KeyList, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    require_service(&mut tx, service).await?;
    let rows: Vec<(String, Json<Vec<String>>)> = sqlx::query_as(
        "SELECT fingerprint,emails FROM public_keys WHERE account_id=? ORDER BY imported_at DESC,fingerprint LIMIT ?",
    )
    .bind(service)
    .bind(MAX_KEYS)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(KeyList {
        keys: rows
            .into_iter()
            .map(|(fingerprint, emails)| PublicKeyView {
                fingerprint,
                emails: emails.0,
            })
            .collect(),
    })
}

pub(super) async fn load(db: &SqlitePool, service: i64) -> Result<Vec<StoredKey>, sqlx::Error> {
    sqlx::query_as(
        "SELECT fingerprint,key AS public_key,emails FROM public_keys WHERE account_id=? ORDER BY fingerprint LIMIT ?",
    )
    .bind(service)
    .bind(MAX_KEYS)
    .fetch_all(db)
    .await
}

pub(super) async fn import(
    db: &SqlitePool,
    service: i64,
    message: Option<i64>,
    fingerprint: String,
    bytes: Vec<u8>,
    email: String,
) -> Result<ImportedKey, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    require_service(&mut tx, service).await?;
    if let Some(message) = message {
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM placements p JOIN folders f
                ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
                WHERE p.message_id=? AND f.account_id=? AND f.selectable=1)",
        )
        .bind(message)
        .bind(service)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        if !current {
            return Err(missing("Message not found."));
        }
    }

    // Never replace an existing certificate on re-import. That could strip a revocation.
    let existing: Option<Json<Vec<String>>> =
        sqlx::query_scalar("SELECT emails FROM public_keys WHERE account_id=? AND fingerprint=?")
            .bind(service)
            .bind(&fingerprint)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    if let Some(Json(mut emails)) = existing {
        if emails.contains(&email) {
            return Ok(ImportedKey { fingerprint });
        }
        if emails.len() >= MAX_ADDRESSES {
            return Err(ApiError::conflict(
                "This public key already has 16 mailbox addresses.",
            ));
        }
        emails.push(email);
        update_addresses(&mut tx, service, &fingerprint, emails).await?;
    } else {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM public_keys WHERE account_id=?")
            .bind(service)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
        if count >= MAX_KEYS {
            return Err(ApiError::conflict(
                "Remove a public key before importing another.",
            ));
        }
        sqlx::query("INSERT INTO public_keys(account_id,fingerprint,key,emails) VALUES (?,?,?,?)")
            .bind(service)
            .bind(&fingerprint)
            .bind(bytes)
            .bind(Json([email]))
            .execute(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    }
    live::publish(&mut *tx, Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(ImportedKey { fingerprint })
}

pub(super) async fn replace_bindings(
    db: &SqlitePool,
    service: i64,
    fingerprint: &str,
    emails: &[String],
) -> Result<(), ApiError> {
    if emails.is_empty() || emails.len() > MAX_ADDRESSES {
        return Err(bad("Enter between 1 and 16 mailbox addresses."));
    }
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    require_service(&mut tx, service).await?;
    update_addresses(&mut tx, service, fingerprint, emails.to_vec()).await?;
    live::publish(&mut *tx, Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(())
}

pub(super) async fn remove(
    db: &SqlitePool,
    service: i64,
    fingerprint: &str,
) -> Result<(), ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    require_service(&mut tx, service).await?;
    let deleted = sqlx::query("DELETE FROM public_keys WHERE account_id=? AND fingerprint=?")
        .bind(service)
        .bind(fingerprint)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if deleted.rows_affected() == 0 {
        return Err(missing("Public key not found."));
    }
    live::publish(&mut *tx, Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)
}

async fn require_service(db: &mut SqliteConnection, service: i64) -> Result<(), ApiError> {
    if !accounts::get(db, service)
        .await
        .map_err(ApiError::internal)?
        .is_some_and(|a| a.kind == accounts::Kind::Mail)
    {
        return Err(missing("Mail account not found."));
    }
    Ok(())
}

async fn update_addresses(
    db: &mut SqliteConnection,
    service: i64,
    fingerprint: &str,
    mut emails: Vec<String>,
) -> Result<(), ApiError> {
    emails.sort_unstable();
    emails.dedup();
    let result =
        sqlx::query("UPDATE public_keys SET emails=? WHERE account_id=? AND fingerprint=?")
            .bind(Json(emails))
            .bind(service)
            .bind(fingerprint)
            .execute(db)
            .await
            .map_err(ApiError::internal)?;
    if result.rows_affected() == 0 {
        return Err(missing("Public key not found."));
    }
    Ok(())
}
