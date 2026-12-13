use axum::{
    Json,
    http::{HeaderMap, StatusCode, header},
};
use schemars::JsonSchema;
use serde::Serialize;
use sqlx::{FromRow, Sqlite, SqlitePool, Transaction};
use url::Url;

use super::{
    Kind, ObjectDetail, content, invalid, not_found, object, open_credentials,
    transport::{self, Dav, RemoteObject},
};
use crate::{api::ApiError, storage::Store};

pub(crate) mod object_put;
pub(crate) mod transfer;

pub(super) struct Target {
    pub cached: CachedTarget,
    account: crate::db::accounts::Account,
}

#[derive(FromRow)]
pub(super) struct CachedTarget {
    pub collection_id: i64,
    collection_url: String,
    writable: bool,
    account_id: i64,
    pub object_id: Option<i64>,
    object_generation: Option<i64>,
    object_url: Option<String>,
    etag: Option<String>,
    pub raw: Option<String>,
}

pub(super) async fn existing(db: &SqlitePool, kind: Kind, id: i64) -> Result<Target, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let cached: CachedTarget = sqlx::query_as(
        "SELECT c.id AS collection_id,c.url AS collection_url,c.writable,c.account_id,
                o.id AS object_id,o.generation AS object_generation,o.url AS object_url,o.etag,o.raw
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE o.id=? AND c.kind=?",
    )
    .bind(id)
    .bind(kind.collection_kind())
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(not_found)?;
    let account = super::account(&mut tx, cached.account_id, kind).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Target { cached, account })
}

pub(super) async fn destination(
    db: &SqlitePool,
    kind: Kind,
    id: Option<i64>,
) -> Result<Target, ApiError> {
    if id.is_some_and(|id| id < 1) {
        return Err(invalid("Choose a valid DAV collection."));
    }
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let preferred = super::preferences::preferred_in(&mut tx, kind).await?;
    let target = sqlx::query_as(
        "SELECT c.id AS collection_id,c.url AS collection_url,c.writable,c.account_id,
                NULL AS object_id,NULL AS object_generation,NULL AS object_url,NULL AS etag,NULL AS raw
         FROM collections c
         WHERE c.kind=? AND ((? IS NULL AND c.writable=1) OR c.id=?)
         ORDER BY c.id IS NOT ?,c.id LIMIT 1",
    )
    .bind(kind.collection_kind())
    .bind(id)
    .bind(id)
    .bind(preferred)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let cached: CachedTarget = target.ok_or_else(|| match id {
        Some(_) => not_found(),
        None => invalid("Choose a writable DAV collection."),
    })?;
    if !cached.writable {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Choose a writable DAV collection.".into(),
        ));
    }
    let account = super::account(&mut tx, cached.account_id, kind).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Target { cached, account })
}

fn conflict(message: &str) -> ApiError {
    ApiError::conflict(message)
}

fn upstream() -> ApiError {
    ApiError(
        StatusCode::BAD_GATEWAY,
        "The DAV provider request could not be completed.".into(),
    )
}

fn check_status(status: StatusCode, delete: bool) -> Result<(), ApiError> {
    match (status, delete) {
        (StatusCode::OK | StatusCode::NO_CONTENT, _)
        | (StatusCode::CREATED, false)
        | (StatusCode::NOT_FOUND | StatusCode::GONE, true) => Ok(()),
        (StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::PRECONDITION_FAILED, _) => Err(
            conflict("The DAV resource changed on the provider. Refresh and try again."),
        ),
        (StatusCode::FORBIDDEN, _) => Err(ApiError(
            StatusCode::FORBIDDEN,
            "The provider does not allow this change.".into(),
        )),
        _ => Err(upstream()),
    }
}

impl Target {
    fn client(&self, store: &Store, user: i64, kind: Kind) -> Result<(Dav, Url), ApiError> {
        let credentials =
            open_credentials(store, user, &self.account).map_err(ApiError::internal)?;
        let base = transport::service_url(super::account_url(&self.account)?)
            .map_err(ApiError::internal)?;
        let collection =
            transport::service_url(&self.cached.collection_url).map_err(ApiError::internal)?;
        Ok((Dav::new(base, kind, credentials), collection))
    }

    pub(super) fn reviewed(&self, headers: &HeaderMap) -> Result<&str, ApiError> {
        let reviewed = self
            .cached
            .etag
            .as_deref()
            .and_then(transport::strong_etag)
            .ok_or_else(|| {
                conflict("Refresh this DAV resource before changing it. It has no strong ETag.")
            })?;
        if let Some(header) = headers.get(header::IF_MATCH) {
            let header = header
                .to_str()
                .ok()
                .map(str::trim)
                .and_then(transport::strong_etag)
                .ok_or_else(|| invalid("Provide a single strong ETag in If-Match."))?;
            if header != reviewed {
                return Err(ApiError(
                    StatusCode::PRECONDITION_FAILED,
                    "The cached DAV resource changed. Reload and try again.".into(),
                ));
            }
        }
        Ok(reviewed)
    }

    async fn fence(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        refresh: bool,
    ) -> Result<i64, ApiError> {
        // A sync started before the provider mutation cannot commit a snapshot after this
        // transaction. A sync started after it reads the provider's new state.
        sqlx::query_scalar(
            "UPDATE accounts
             SET generation=generation+1,
                 next_sync_at=CASE WHEN ? OR generation<>? THEN ? ELSE next_sync_at END
             WHERE id=? AND url=? AND secret=? AND EXISTS(
                 SELECT 1 FROM collections WHERE id=? AND account_id=accounts.id AND url=?
             )
             RETURNING generation",
        )
        .bind(refresh)
        .bind(self.account.generation)
        .bind(super::sync::EDIT_REFRESH_DUE)
        .bind(self.account.id)
        .bind(super::account_url(&self.account)?)
        .bind(&self.account.secret)
        .bind(self.cached.collection_id)
        .bind(&self.cached.collection_url)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| {
            conflict("The provider accepted the change, but its local connection changed.")
        })
    }
}

pub(super) async fn put(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    kind: Kind,
    target: &Target,
    name_or_tag: Put<'_>,
    raw: String,
) -> Result<Json<ObjectDetail>, ApiError> {
    let (dav, collection) = target.client(store, user, kind)?;
    let (href, reviewed) = match name_or_tag {
        Put::New(filename) | Put::Copy(filename) => (filename, None),
        Put::Update(reviewed) => (
            target.cached.object_url.as_deref().ok_or_else(not_found)?,
            Some(reviewed),
        ),
    };
    if raw.len() > transport::MAX_OBJECT {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "The DAV object exceeds 1 MiB.".into(),
        ));
    }
    let proposed = content::project(kind, &raw)
        .map_err(|_| invalid("The change would produce an invalid DAV document."))?;
    let url = dav
        .object_url(&collection, href)
        .map_err(ApiError::internal)?;
    let response = match dav.put(&url, &raw, reviewed).await {
        Ok(response) => response,
        Err(_) => {
            unconfirmed_write(db, target, reviewed).await;
            return Err(upstream());
        }
    };
    if let Err(error) = check_status(response.status(), false) {
        if indeterminate(response.status()) {
            unconfirmed_write(db, target, reviewed).await;
        }
        return Err(error);
    }
    let tag = transport::response_etag(&response).and_then(transport::strong_etag);
    if matches!(name_or_tag, Put::Copy(_)) {
        let expected = CopyMatch::Edited {
            raw: &raw,
            uid: proposed.0.uid.as_deref(),
        };
        let stored = match confirm_copy(&dav, kind, &url, tag, expected).await {
            Ok(stored) => stored,
            Err(_) => return Err(unconfirmed_copy(db, target).await),
        };
        return store_put(db, kind, target, reviewed, &url, stored).await;
    }
    let (etag, raw, (summary, search)) = if let Some(tag) = tag {
        // A strong validator in a successful PUT response describes the submitted representation.
        (Some(tag.to_owned()), raw, proposed)
    } else {
        // Providers may normalize writes and omit their validator. Fetch the
        // representation before associating a new validator with the cache.
        let remote = RemoteObject {
            url: url.clone(),
            etag: tag.map(str::to_owned),
        };
        match dav.fetch(&remote).await {
            Ok((tag, stored)) => match content::project(kind, &stored) {
                Ok(projection) => (tag, stored, projection),
                Err(_) => (None, raw, proposed),
            },
            Err(_) => (None, raw, proposed),
        }
    };
    store_put(
        db,
        kind,
        target,
        reviewed,
        &url,
        StoredObject {
            etag,
            raw,
            summary,
            search,
        },
    )
    .await
}

enum CopyMatch<'a> {
    Edited { raw: &'a str, uid: Option<&'a str> },
    Preserve(&'a [String]),
}

async fn confirm_copy(
    dav: &Dav,
    kind: Kind,
    url: &Url,
    etag: Option<&str>,
    expected: CopyMatch<'_>,
) -> anyhow::Result<StoredObject> {
    let remote = RemoteObject {
        url: url.clone(),
        etag: etag.map(str::to_owned),
    };
    let (etag, raw) = dav.fetch(&remote).await?;
    let (summary, search) = content::project(kind, &raw)?;
    let matches = match expected {
        CopyMatch::Edited { raw: expected, uid } => {
            raw == expected || uid.is_some_and(|uid| summary.uid.as_deref() == Some(uid))
        }
        CopyMatch::Preserve(lines) => content::unfold(&raw)? == lines,
    };
    anyhow::ensure!(matches, "DAV copy did not match the submitted object");
    Ok(StoredObject {
        etag,
        raw,
        summary,
        search,
    })
}

struct StoredObject {
    etag: Option<String>,
    raw: String,
    summary: content::Summary,
    search: String,
}

async fn store_put(
    db: &SqlitePool,
    kind: Kind,
    target: &Target,
    reviewed: Option<&str>,
    url: &Url,
    stored: StoredObject,
) -> Result<Json<ObjectDetail>, ApiError> {
    let StoredObject {
        etag,
        raw,
        summary,
        search,
    } = stored;
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let current: Option<(i64, Option<String>)> =
        sqlx::query_as("SELECT id,etag FROM items WHERE collection_id=? AND url=?")
            .bind(target.cached.collection_id)
            .bind(url.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    let replace = match (&current, reviewed) {
        (None, None) => true,
        (Some((id, tag)), Some(reviewed)) => {
            Some(*id) == target.cached.object_id && tag.as_deref() == Some(reviewed)
        }
        _ => false,
    };
    let has_validator = etag.as_deref().and_then(transport::strong_etag).is_some();
    let generation = target.fence(&mut tx, !replace || !has_validator).await?;
    let id = if replace {
        Some(
            sqlx::query_scalar(
                "INSERT INTO items(collection_id,url,etag,raw,summary,search_text,generation)
             VALUES (?,?,?,?,?,?,?) ON CONFLICT(collection_id,url) DO UPDATE SET etag=excluded.etag,
             raw=excluded.raw,summary=excluded.summary,search_text=excluded.search_text,
             generation=excluded.generation RETURNING id",
            )
            .bind(target.cached.collection_id)
            .bind(url.as_str())
            .bind(etag)
            .bind(raw)
            .bind(summary.cached_json().map_err(ApiError::internal)?)
            .bind(search)
            .bind(generation)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::internal)?,
        )
    } else {
        current.map(|(id, _)| id)
    };
    tx.commit().await.map_err(ApiError::internal)?;
    let id = id.ok_or_else(|| {
        conflict("The provider accepted the write, but the cached resource changed. Refresh to see the result.")
    })?;
    object(db, kind, id).await
}

pub(super) enum Put<'a> {
    New(&'a str),
    Copy(&'a str),
    Update(&'a str),
}

/// Whether a failed provider response may still mean the provider applied the change.
fn indeterminate(status: StatusCode) -> bool {
    status == StatusCode::REQUEST_TIMEOUT || status.is_server_error() || status.is_success()
}

/// Forget the reviewed validator of a write the provider may have applied, or make the
/// service due for readback when no cached object was reviewed.
async fn unconfirmed_write(db: &SqlitePool, target: &Target, reviewed: Option<&str>) {
    match reviewed {
        Some(tag) => invalidate_reviewed(db, target, tag).await,
        None => schedule_refresh(db, target).await,
    }
}

async fn schedule_refresh(db: &SqlitePool, target: &Target) {
    if let Err(error) = sqlx::query("UPDATE accounts SET next_sync_at=? WHERE id=?")
        .bind(super::sync::EDIT_REFRESH_DUE)
        .bind(target.account.id)
        .execute(db)
        .await
    {
        tracing::warn!("Could not schedule a DAV service refresh");
        tracing::debug!(%error, "Could not schedule a DAV service refresh");
    }
}

async fn unconfirmed_copy(db: &SqlitePool, target: &Target) -> ApiError {
    schedule_refresh(db, target).await;
    ApiError(
        StatusCode::BAD_GATEWAY,
        "The destination did not confirm the DAV copy. The source was left in place.".into(),
    )
}

pub(super) struct MoveDestination {
    pub collection_id: i64,
    pub raw: String,
}

pub(super) async fn move_to(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    kind: Kind,
    source: Target,
    headers: &HeaderMap,
    requested: MoveDestination,
) -> Result<(ObjectDetail, Option<String>), ApiError> {
    let reviewed = source.reviewed(headers)?;
    let destination = destination(db, kind, Some(requested.collection_id)).await?;
    let (dav, collection) = source.client(store, user, kind)?;
    let href = source.cached.object_url.as_deref().ok_or_else(not_found)?;
    let url = dav
        .object_url(&collection, href)
        .map_err(ApiError::internal)?;
    let filename = url
        .path_segments()
        .and_then(Iterator::last)
        .ok_or_else(not_found)?;
    let remote = RemoteObject {
        url: url.clone(),
        etag: Some(reviewed.to_owned()),
    };
    dav.fetch(&remote).await.map_err(|_| {
        conflict("The source DAV resource could not be verified. Refresh and try again.")
    })?;
    let Json(copied) = put(
        db,
        store,
        user,
        kind,
        &destination,
        Put::Copy(filename),
        requested.raw,
    )
    .await?;
    let warning = delete(db, store, user, kind, source, headers).await.err().map(|_| {
        "The destination copy was verified, but the original could not be removed. Refresh both collections before retrying.".into()
    });
    Ok((copied, warning))
}

pub(super) async fn delete(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    kind: Kind,
    target: Target,
    headers: &HeaderMap,
) -> Result<(), ApiError> {
    let reviewed = target.reviewed(headers)?;
    let (dav, collection) = target.client(store, user, kind)?;
    let href = target.cached.object_url.as_deref().ok_or_else(not_found)?;
    let url = dav
        .object_url(&collection, href)
        .map_err(ApiError::internal)?;
    let response = match dav.delete(&url, reviewed).await {
        Ok(response) => response,
        Err(_) => {
            invalidate_reviewed(db, &target, reviewed).await;
            return Err(upstream());
        }
    };
    if let Err(error) = check_status(response.status(), true) {
        if indeterminate(response.status()) {
            invalidate_reviewed(db, &target, reviewed).await;
        }
        return Err(error);
    }
    store_delete(db, &target, reviewed).await
}

async fn store_delete(db: &SqlitePool, target: &Target, reviewed: &str) -> Result<(), ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let result = sqlx::query("DELETE FROM items WHERE id=? AND collection_id=? AND etag=?")
        .bind(target.cached.object_id)
        .bind(target.cached.collection_id)
        .bind(reviewed)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    target.fence(&mut tx, result.rows_affected() == 0).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(())
}

/// The reason a reviewed contact change failed.
///
/// - `invalid-version`: the supplied version is not a strong ETag.
/// - `stale`: the contact or its address book changed since the review.
/// - `unavailable`: the server could not verify the contact or its provider version.
/// - `rejected`: the provider or the cache refused the change.
/// - `uncertain`: the server could not confirm the provider outcome. Refresh before retrying.
#[derive(Clone, Copy, Serialize, JsonSchema)]
#[schemars(rename = "DavContactWriteProblem")]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ContactWriteProblem {
    InvalidVersion,
    Stale,
    Unavailable,
    Rejected,
    Uncertain,
}

impl ContactWriteProblem {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::InvalidVersion => "Supply the contact's current strong ETag.",
            Self::Stale => "The contact or its address book changed. Refresh and review it again.",
            Self::Unavailable => {
                "The selected contact or its provider version could not be verified."
            }
            Self::Rejected => "The provider or cache rejected the contact change.",
            Self::Uncertain => {
                "The provider outcome could not be confirmed. Refresh before taking further action."
            }
        }
    }

    fn response(status: StatusCode) -> Self {
        match status {
            StatusCode::NOT_FOUND
            | StatusCode::GONE
            | StatusCode::CONFLICT
            | StatusCode::PRECONDITION_FAILED => Self::Stale,
            StatusCode::REQUEST_TIMEOUT => Self::Uncertain,
            _ if status.is_server_error() || status.is_success() => Self::Uncertain,
            _ => Self::Rejected,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct ContactReview<'a> {
    pub id: i64,
    pub etag: &'a str,
    pub snapshot: Option<ContactSnapshot<'a>>,
}

#[derive(Clone, Copy)]
pub(crate) struct ContactSnapshot<'a> {
    pub address_book_id: i64,
    pub service_id: i64,
    pub generation: i64,
    pub url: &'a str,
    pub raw: &'a str,
}

pub(super) async fn contact_target(
    db: &SqlitePool,
    review: ContactReview<'_>,
) -> Result<Target, ContactWriteProblem> {
    use ContactWriteProblem::{InvalidVersion, Stale, Unavailable};
    let etag = transport::strong_etag(review.etag).ok_or(InvalidVersion)?;
    let target = existing(db, Kind::Carddav, review.id)
        .await
        .map_err(|_| Unavailable)?;
    if target.cached.etag.as_deref() != Some(etag) {
        return Err(Stale);
    }
    if review.snapshot.is_some_and(|snapshot| {
        target.cached.collection_id != snapshot.address_book_id
            || target.account.id != snapshot.service_id
            || target.cached.object_generation != Some(snapshot.generation)
            || target.cached.object_url.as_deref() != Some(snapshot.url)
            || target.cached.raw.as_deref() != Some(snapshot.raw)
    }) {
        return Err(Stale);
    }
    Ok(target)
}

fn contact_provider(
    target: &Target,
    store: &Store,
    user: i64,
) -> Result<(Dav, Url), ContactWriteProblem> {
    let (dav, collection) = target
        .client(store, user, Kind::Carddav)
        .map_err(|_| ContactWriteProblem::Unavailable)?;
    let href = target
        .cached
        .object_url
        .as_deref()
        .ok_or(ContactWriteProblem::Unavailable)?;
    let url = dav
        .object_url(&collection, href)
        .map_err(|_| ContactWriteProblem::Unavailable)?;
    Ok((dav, url))
}

pub(crate) async fn verify_reviewed_contact(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    review: ContactReview<'_>,
) -> Result<(), ContactWriteProblem> {
    let target = contact_target(db, review).await?;
    verify_contact(store, user, &target, review.etag).await
}

pub(super) async fn verify_contact(
    store: &Store,
    user: i64,
    target: &Target,
    etag: &str,
) -> Result<(), ContactWriteProblem> {
    let (dav, url) = contact_provider(target, store, user)?;
    let remote = RemoteObject {
        url,
        etag: Some(etag.to_owned()),
    };
    let (_, raw) = dav.fetch(&remote).await.map_err(|error| {
        match error
            .downcast_ref::<transport::ObjectHttpStatus>()
            .map(|error| error.0)
        {
            Some(
                StatusCode::NOT_FOUND
                | StatusCode::GONE
                | StatusCode::CONFLICT
                | StatusCode::PRECONDITION_FAILED,
            ) => ContactWriteProblem::Stale,
            _ => ContactWriteProblem::Unavailable,
        }
    })?;
    if target.cached.raw.as_deref() != Some(&raw) {
        return Err(ContactWriteProblem::Stale);
    }
    Ok(())
}

pub(crate) async fn verify_saved_contact(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    saved: &ObjectDetail,
) -> Result<(), ContactWriteProblem> {
    let etag = saved
        .object
        .etag
        .as_deref()
        .ok_or(ContactWriteProblem::InvalidVersion)?;
    let target = contact_target(
        db,
        ContactReview {
            id: saved.object.id,
            etag,
            snapshot: None,
        },
    )
    .await?;
    if target.cached.collection_id != saved.object.collection_id
        || target.cached.raw.as_deref() != Some(&saved.raw)
    {
        return Err(ContactWriteProblem::Stale);
    }
    verify_contact(store, user, &target, etag).await
}

// An interrupted mutation may have been accepted. Clear only the reviewed
// validator, fencing an in-flight sync and making the service due for readback.
async fn unconfirmed_contact(db: &SqlitePool, target: &Target, etag: &str) -> ContactWriteProblem {
    invalidate_reviewed(db, target, etag).await;
    ContactWriteProblem::Uncertain
}

async fn invalidate_reviewed(db: &SqlitePool, target: &Target, etag: &str) {
    let refresh = async {
        let mut tx = db
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(ApiError::internal)?;
        let generation = target.fence(&mut tx, true).await?;
        sqlx::query(
            "UPDATE items SET etag=NULL,generation=?
            WHERE id=? AND collection_id=? AND etag=? AND generation=?",
        )
        .bind(generation)
        .bind(target.cached.object_id)
        .bind(target.cached.collection_id)
        .bind(etag)
        .bind(target.cached.object_generation)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        tx.commit().await.map_err(ApiError::internal)?;
        Ok::<(), ApiError>(())
    };
    if refresh.await.is_err() {
        tracing::warn!(
            service_id = target.account.id,
            "could not invalidate an unconfirmed DAV write"
        );
    }
}

pub(crate) async fn save_reviewed_contact(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    review: ContactReview<'_>,
    raw: String,
) -> Result<ObjectDetail, ContactWriteProblem> {
    let target = contact_target(db, review).await?;
    replace_contact(db, store, user, &target, review.etag, raw).await
}

pub(super) async fn replace_contact(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    target: &Target,
    reviewed: &str,
    raw: String,
) -> Result<ObjectDetail, ContactWriteProblem> {
    use ContactWriteProblem::Rejected;
    if raw.len() > transport::MAX_OBJECT {
        return Err(Rejected);
    }
    let proposed = content::unfold(&raw).map_err(|_| Rejected)?;
    let (dav, url) = contact_provider(target, store, user)?;
    let Ok(response) = dav.put(&url, &raw, Some(reviewed)).await else {
        return Err(unconfirmed_contact(db, target, reviewed).await);
    };
    if check_status(response.status(), false).is_err() {
        let problem = ContactWriteProblem::response(response.status());
        return Err(if matches!(problem, ContactWriteProblem::Uncertain) {
            unconfirmed_contact(db, target, reviewed).await
        } else {
            problem
        });
    }
    let remote = RemoteObject {
        url: url.clone(),
        etag: transport::response_etag(&response)
            .and_then(transport::strong_etag)
            .map(str::to_owned),
    };
    let Ok((Some(etag), stored)) = dav.fetch(&remote).await else {
        return Err(unconfirmed_contact(db, target, reviewed).await);
    };
    if transport::strong_etag(&etag).is_none()
        || content::unfold(&stored).ok().as_ref() != Some(&proposed)
        || etag == reviewed && target.cached.raw.as_deref() != Some(stored.as_str())
    {
        return Err(unconfirmed_contact(db, target, reviewed).await);
    }
    let Ok((summary, search)) = content::project(Kind::Carddav, &stored) else {
        return Err(unconfirmed_contact(db, target, reviewed).await);
    };
    let saved = store_put(
        db,
        Kind::Carddav,
        target,
        Some(reviewed),
        &url,
        StoredObject {
            etag: Some(etag.clone()),
            raw: stored.clone(),
            summary,
            search,
        },
    )
    .await;
    match saved {
        Ok(Json(object)) if object.object.etag.as_ref() == Some(&etag) && object.raw == stored => {
            Ok(object)
        }
        _ => Err(unconfirmed_contact(db, target, reviewed).await),
    }
}

pub(crate) async fn delete_reviewed_contact(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    review: ContactReview<'_>,
) -> Result<(), ContactWriteProblem> {
    let target = contact_target(db, review).await?;
    let (dav, url) = contact_provider(&target, store, user)?;
    let Ok(response) = dav.delete(&url, review.etag).await else {
        return Err(unconfirmed_contact(db, &target, review.etag).await);
    };
    if check_status(response.status(), true).is_err() {
        let problem = ContactWriteProblem::response(response.status());
        return Err(if matches!(problem, ContactWriteProblem::Uncertain) {
            unconfirmed_contact(db, &target, review.etag).await
        } else {
            problem
        });
    }
    if store_delete(db, &target, review.etag).await.is_err() {
        return Err(unconfirmed_contact(db, &target, review.etag).await);
    }
    Ok(())
}
