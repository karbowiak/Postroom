use anyhow::{Context, Result, ensure};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use url::Url;
use uuid::Uuid;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind, invalid, not_found,
        transport::{self, Dav, Node},
    },
    secrets,
};

use super::{
    ConfiguredTarget, DAV, ReportedProperties,
    access::{collection_lock, now},
    configured, tokens, unavailable, write,
};

const MAX_LOCK_SECONDS: u32 = 300;
const LEASE_SCOPE: &str = "dav-object-lock-lease-v1";
const PROPERTIES: &str = r#"<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:supportedlock/><d:lockdiscovery/></d:prop></d:propfind>"#;

/// A request to lock or unlock a calendar object or contact on the provider.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum ObjectLockRequest {
    /// Acquire an exclusive depth-zero write lock for up to five minutes.
    #[schemars(extend("maxProperties" = 3))]
    Acquire {
        /// Local object ID.
        #[serde(rename = "objectId")]
        #[schemars(range(min = 1))]
        object_id: i64,
        /// Strong ETag of the reviewed object.
        #[schemars(length(max = 512))]
        etag: String,
    },
    /// Release exactly the Postroom-issued lease for this object.
    #[schemars(extend("maxProperties" = 3))]
    Release {
        /// Local object ID.
        #[serde(rename = "objectId")]
        #[schemars(range(min = 1))]
        object_id: i64,
        /// Lease from the acquire result.
        #[schemars(length(max = 768))]
        lease: String,
    },
}

/// The outcome of a lock request.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObjectLockResult {
    /// Local object ID.
    object_id: i64,
    /// Outcome of the request.
    state: LockState,
    /// Opaque Postroom lease. Keep it private and pass it to release the lock.
    #[schemars(length(max = 768))]
    lease: Option<String>,
    /// Seconds remaining when the provider confirmed the bounded lock.
    #[schemars(range(max = 300))]
    expires_in_seconds: Option<u32>,
    /// HTTP status from the provider, when it answered.
    provider_status: Option<u16>,
}

/// The outcome of a lock or unlock request.
///
/// - `acquired`: the provider confirmed the lock. Keep the lease to release it.
/// - `released`: the provider confirmed the release.
/// - `not-held`: the provider holds no lock for this lease.
/// - `busy`: another lock already holds the object.
/// - `stale`: the object, its ETag or the service changed. Refresh and review again.
/// - `unsupported`: the provider does not support bounded exclusive write locks.
/// - `rejected`: the provider refused the request.
/// - `uncertain`: the outcome is unknown.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum LockState {
    Acquired,
    Released,
    NotHeld,
    Busy,
    Stale,
    Unsupported,
    Rejected,
    /// Read the resource again before attempting another lock or unlock.
    Uncertain,
}

#[derive(Serialize, Deserialize)]
struct Lease {
    target: [u8; 32],
    token: String,
    owner: Uuid,
    expires_at: u64,
}

struct Resource {
    service: ConfiguredTarget,
    dav: Dav,
    collection: Url,
    url: Url,
    etag: Option<String>,
    identity: [u8; 32],
}

impl Resource {
    async fn lookup(
        server: &Server,
        db: &SqlitePool,
        user: i64,
        kind: Kind,
        id: i64,
    ) -> Result<Self, ApiError> {
        if id < 1 {
            return Err(invalid("Choose a valid DAV object ID."));
        }
        let (collection_id, href, etag): (i64, String, Option<String>) = sqlx::query_as(
            "SELECT o.collection_id,o.url,o.etag FROM items o JOIN collections c ON c.id=o.collection_id
             WHERE o.id=? AND c.kind=?",
        ).bind(id).bind(kind.collection_kind()).fetch_optional(db).await.map_err(ApiError::internal)?.ok_or_else(not_found)?;
        let service = configured(db, kind, None, Some(collection_id)).await?;
        let dav = service.client(&server.store, user, kind)?;
        let collection =
            transport::service_url(service.collection_url.as_deref().ok_or_else(not_found)?)
                .map_err(unavailable)?;
        let url = dav.object_url(&collection, &href).map_err(unavailable)?;
        let identity = lock_identity(
            kind,
            id,
            service.service_id,
            collection_id,
            &url,
            service.account.secret.as_deref().unwrap_or_default(),
        )
        .map_err(ApiError::internal)?;
        Ok(Self {
            service,
            dav,
            collection,
            url,
            etag,
            identity,
        })
    }

    async fn supports_lock(&self) -> Result<bool, ApiError> {
        let options = self.dav.options(&self.url).await.map_err(unavailable)?;
        let allow = tokens(options.headers(), "allow").map_err(unavailable)?;
        let class = tokens(options.headers(), "dav").map_err(unavailable)?;
        Ok(options.status().is_success()
            && allow.is_some_and(|values| {
                ["LOCK", "UNLOCK"]
                    .iter()
                    .all(|method| values.iter().any(|value| value == method))
            })
            && class.is_some_and(|values| values.iter().any(|value| value == "2")))
    }

    async fn properties(&self) -> Result<Option<Node>> {
        let response = self.dav.read_properties(&self.url, PROPERTIES).await?;
        if matches!(response.status(), StatusCode::NOT_FOUND | StatusCode::GONE) {
            return Ok(None);
        }
        ensure!(
            response.status() == StatusCode::MULTI_STATUS,
            "DAV did not return object lock properties"
        );
        Ok(Some(self.dav.capability_row(&self.url, response).await?))
    }

    fn confirms<'a>(&self, locks: &'a Node, lease: &Lease) -> Result<Option<&'a Node>> {
        let expected_owner = format!("urn:uuid:{}", lease.owner);
        for entry in &locks.children {
            ensure!(entry.is(DAV, "activelock"), "unknown DAV lock entry");
            let token = entry
                .required(DAV, "locktoken")?
                .required(DAV, "href")?
                .value()?;
            if token != lease.token {
                continue;
            }
            let owner = entry
                .required(DAV, "owner")?
                .required(DAV, "href")?
                .value()?;
            let root = entry
                .required(DAV, "lockroot")?
                .required(DAV, "href")?
                .value()?;
            let same = self.dav.object_url(&self.collection, root)?;
            ensure!(
                owner == expected_owner
                    && same == self.url
                    && entry.required(DAV, "depth")?.value()? == "0"
                    && entry
                        .required(DAV, "lockscope")?
                        .required(DAV, "exclusive")
                        .is_ok()
                    && entry
                        .required(DAV, "locktype")?
                        .required(DAV, "write")
                        .is_ok(),
                "DAV lock readback did not match the reviewed object"
            );
            return Ok(Some(entry));
        }
        Ok(None)
    }
}

pub(in crate::dav) fn lock_identity(
    kind: Kind,
    id: i64,
    service_id: i64,
    collection_id: i64,
    url: &Url,
    credentials: &[u8],
) -> Result<[u8; 32]> {
    let fields = serde_json::to_vec(&(kind, id, service_id, collection_id, url.as_str()))?;
    let mut hash = Sha256::new();
    hash.update((credentials.len() as u64).to_be_bytes());
    hash.update(credentials);
    hash.update(fields);
    Ok(hash.finalize().into())
}

pub(in crate::dav) fn reviewed_lock_token(
    server: &Server,
    user: i64,
    identity: [u8; 32],
    value: &str,
) -> Result<Option<String>, ApiError> {
    let Some(lease) = read_lease(server, user, value) else {
        return Ok(None);
    };
    Ok((lease.target == identity && lease.expires_at > now()?).then_some(lease.token))
}

fn lock_data(row: &Node) -> Result<(ReportedProperties<'_>, &Node)> {
    let report = ReportedProperties::from_row(Some(row))?;
    let resource = report
        .get(DAV, "resourcetype")
        .context("missing DAV resource type")?;
    ensure!(
        resource.child(DAV, "collection").is_none(),
        "DAV object became a collection"
    );
    let locks = report
        .get(DAV, "lockdiscovery")
        .context("missing DAV lock discovery")?;
    ensure!(
        locks.text.trim().is_empty() && locks.children.len() <= 16,
        "invalid DAV lock discovery"
    );
    Ok((report, locks))
}

fn supports_exclusive(props: &ReportedProperties<'_>) -> bool {
    props.get(DAV, "supportedlock").is_some_and(|node| {
        node.children.iter().any(|entry| {
            entry.is(DAV, "lockentry")
                && entry
                    .child(DAV, "lockscope")
                    .is_some_and(|scope| scope.child(DAV, "exclusive").is_some())
                && entry
                    .child(DAV, "locktype")
                    .is_some_and(|kind| kind.child(DAV, "write").is_some())
        })
    })
}

fn valid_token(token: &str) -> bool {
    let value = token
        .strip_prefix("opaquelocktoken:")
        .or_else(|| token.strip_prefix("urn:uuid:"));
    value.is_some_and(|id| id.len() == 36 && Uuid::parse_str(id).is_ok())
}

fn read_lease(server: &Server, user: i64, value: &str) -> Option<Lease> {
    if value.len() > 768 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(value).ok()?;
    let raw = secrets::open(server.store.root(), user, LEASE_SCOPE, &bytes).ok()?;
    let lease: Lease = serde_json::from_slice(&raw).ok()?;
    valid_token(&lease.token).then_some(lease)
}

fn issue_lease(server: &Server, user: i64, lease: &Lease) -> Result<String, ApiError> {
    let raw = serde_json::to_vec(lease).map_err(ApiError::internal)?;
    let sealed =
        secrets::seal(server.store.root(), user, LEASE_SCOPE, &raw).map_err(ApiError::internal)?;
    Ok(URL_SAFE_NO_PAD.encode(sealed))
}

fn failure(status: Option<StatusCode>) -> LockState {
    match status {
        Some(StatusCode::LOCKED) => LockState::Busy,
        Some(StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::PRECONDITION_FAILED) => {
            LockState::Stale
        }
        Some(StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED) => {
            LockState::Unsupported
        }
        Some(status) if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT => {
            LockState::Rejected
        }
        _ => LockState::Uncertain,
    }
}

async fn acquire(
    server: &Server,
    user: i64,
    resource: &Resource,
    db: &SqlitePool,
    etag: &str,
    result: &mut ObjectLockResult,
) -> Result<(), ApiError> {
    if resource.etag.as_deref() != Some(etag) {
        result.state = LockState::Stale;
        return Ok(());
    }
    if !resource.supports_lock().await? {
        result.state = LockState::Unsupported;
        return Ok(());
    }
    let Some(row) = resource.properties().await.map_err(unavailable)? else {
        result.state = LockState::Stale;
        return Ok(());
    };
    let (props, locks) = lock_data(&row).map_err(unavailable)?;
    if !supports_exclusive(&props) {
        result.state = LockState::Unsupported;
        return Ok(());
    }
    let current = props
        .get(DAV, "getetag")
        .and_then(|node| node.value().ok())
        .and_then(transport::strong_etag);
    if current != Some(etag)
        || write::current_generation(db, &resource.service)
            .await?
            .is_none()
    {
        result.state = LockState::Stale;
        return Ok(());
    }
    if !locks.children.is_empty() {
        result.state = LockState::Busy;
        return Ok(());
    }
    let owner = Uuid::new_v4();
    let body = format!(
        r#"<d:lockinfo xmlns:d="{DAV}"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype><d:owner><d:href>urn:uuid:{owner}</d:href></d:owner></d:lockinfo>"#
    );
    let response = resource
        .dav
        .lock_object(&resource.url, etag, body, MAX_LOCK_SECONDS)
        .await
        .ok();
    let status = response.as_ref().map(reqwest::Response::status);
    result.provider_status = status.map(|value| value.as_u16());
    if status != Some(StatusCode::OK) {
        result.state = failure(status);
        return Ok(());
    }
    let token = response
        .as_ref()
        .and_then(|response| response.headers().get("lock-token"))
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix('<')?.strip_suffix('>'))
        .filter(|value| valid_token(value));
    let Some(token) = token else { return Ok(()) };
    let lease = Lease {
        target: resource.identity,
        token: token.to_owned(),
        owner,
        expires_at: now()? + u64::from(MAX_LOCK_SECONDS),
    };
    if let Ok(Some(row)) = resource.properties().await
        && let Ok((_, locks)) = lock_data(&row)
        && let Ok(Some(entry)) = resource.confirms(locks, &lease)
    {
        result.lease = Some(issue_lease(server, user, &lease)?);
        if let Some(seconds) = entry
            .required(DAV, "timeout")
            .and_then(Node::value)
            .ok()
            .and_then(|timeout| timeout.strip_prefix("Second-"))
            .and_then(|seconds| seconds.parse::<u32>().ok())
            .filter(|&seconds| (1..=MAX_LOCK_SECONDS).contains(&seconds))
        {
            result.state = LockState::Acquired;
            result.expires_in_seconds = Some(seconds);
        } else {
            // A provider that disregards the requested maximum must not leave a
            // known overlong lock behind. Undo only the lock just verified above.
            if matches!(release(resource, db, &lease, result).await, Ok(()))
                && matches!(result.state, LockState::Released | LockState::NotHeld)
            {
                result.state = LockState::Unsupported;
                result.lease = None;
            } else {
                result.state = LockState::Uncertain;
            }
        }
    }
    Ok(())
}

async fn release(
    resource: &Resource,
    db: &SqlitePool,
    lease: &Lease,
    result: &mut ObjectLockResult,
) -> Result<(), ApiError> {
    let row = resource.properties().await.map_err(unavailable)?;
    let Some(row) = row else {
        result.state = LockState::NotHeld;
        return Ok(());
    };
    let (_, locks) = lock_data(&row).map_err(unavailable)?;
    if resource
        .confirms(locks, lease)
        .map_err(unavailable)?
        .is_none()
    {
        result.state = LockState::NotHeld;
        return Ok(());
    }
    if write::current_generation(db, &resource.service)
        .await?
        .is_none()
    {
        result.state = LockState::Stale;
        return Ok(());
    }
    let status = resource
        .dav
        .unlock_object(&resource.url, &lease.token)
        .await
        .ok()
        .map(|response| response.status());
    result.provider_status = status.map(|value| value.as_u16());
    if status == Some(StatusCode::NO_CONTENT) {
        if let Ok(row) = resource.properties().await {
            let removed = match row {
                None => true,
                Some(row) => lock_data(&row)
                    .and_then(|(_, locks)| resource.confirms(locks, lease))
                    .is_ok_and(|entry| entry.is_none()),
            };
            if removed {
                result.state = LockState::Released;
            }
        }
    } else {
        result.state = failure(status);
    }
    Ok(())
}

pub(crate) async fn submit(
    server: &Server,
    user: i64,
    kind: Kind,
    input: ObjectLockRequest,
) -> Result<ObjectLockResult, ApiError> {
    let id = match &input {
        ObjectLockRequest::Acquire { object_id, etag } => {
            if transport::strong_etag(etag).is_none() {
                return Err(invalid("Supply the reviewed strong ETag."));
            }
            *object_id
        }
        ObjectLockRequest::Release { object_id, .. } => *object_id,
    };
    let mut result = ObjectLockResult {
        object_id: id,
        state: LockState::Uncertain,
        lease: None,
        expires_in_seconds: None,
        provider_status: None,
    };
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let resource = Resource::lookup(server, db, user, kind, id).await?;
    let _guard = collection_lock(&resource.collection).await;
    match input {
        ObjectLockRequest::Acquire { etag, .. } => {
            acquire(server, user, &resource, db, &etag, &mut result).await?;
        }
        ObjectLockRequest::Release { lease, .. } => {
            let Some(lease) = read_lease(server, user, &lease) else {
                result.state = LockState::Stale;
                return Ok(result);
            };
            if lease.target != resource.identity || lease.expires_at <= now()? {
                result.state = LockState::Stale;
                return Ok(result);
            }
            release(&resource, db, &lease, &mut result).await?;
        }
    }
    Ok(result)
}
