use schemars::JsonSchema;
use std::{
    collections::BTreeMap,
    hash::{DefaultHasher, Hash, Hasher},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Result, ensure};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind, invalid, nextcloud_urls, not_found,
        transport::{self, Dav, Node},
    },
    secrets,
};

use super::{
    ConfiguredTarget, DAV, ReportedProperties, SERVER, configured, unavailable,
    write::{self, WriteRefresh},
};

const OC: &str = "http://owncloud.org/ns";
const ACCESS_PROPERTIES: &str = r#"<d:propfind xmlns:d="DAV:" xmlns:o="http://owncloud.org/ns" xmlns:s="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><d:owner/><d:current-user-principal/><d:current-user-privilege-set/><d:getetag/><o:invite/><s:allowed-sharing-modes/><s:publish-url/></d:prop></d:propfind>"#;
const PRINCIPAL_PROPERTIES: &str =
    r#"<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#;
const MAX_SHARES: usize = 200;
const REVIEW_SECONDS: u64 = 10 * 60;
const REVIEW_SCOPE: &str = "nextcloud-collection-access-review-v1";
static ACCESS_LOCKS: [tokio::sync::Mutex<()>; 64] =
    [const { tokio::sync::Mutex::const_new(()) }; 64];

/// The Nextcloud collection whose shares and publication to read.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CollectionAccessRequest {
    /// Local calendar or address book ID.
    #[schemars(range(min = 1))]
    collection_id: i64,
}

/// A Nextcloud user or group that a share names.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum SharePrincipal {
    /// A Nextcloud user.
    #[schemars(extend("maxProperties" = 2))]
    User {
        /// Local Nextcloud user ID, not an email address lookup or a URL.
        #[schemars(length(max = 128), extend("pattern" = "^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$"))]
        id: String,
    },
    /// A Nextcloud group.
    #[schemars(extend("maxProperties" = 2))]
    Group {
        /// Local Nextcloud group ID.
        #[schemars(length(max = 128), extend("pattern" = "^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$"))]
        id: String,
    },
}

impl SharePrincipal {
    fn parts(&self) -> (&'static str, &str) {
        match self {
            Self::User { id } => ("users", id),
            Self::Group { id } => ("groups", id),
        }
    }

    fn from_href(href: &str) -> Option<Self> {
        let path = href.strip_prefix("principal:principals/")?;
        let (kind, id) = path.split_once('/')?;
        if !valid_principal_id(id) {
            return None;
        }
        let id = id.to_owned();
        match kind {
            "users" => Some(Self::User { id }),
            "groups" => Some(Self::Group { id }),
            _ => None,
        }
    }

    fn href(&self) -> String {
        let (kind, id) = self.parts();
        format!("principal:principals/{kind}/{id}")
    }
}

fn valid_principal_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'_' | b'@' | b'-'))
}

/// The access level of a share: `read-only`, or `read-write` to also change the collection.
#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum ShareAccess {
    ReadOnly,
    ReadWrite,
}

/// A change to the shares of a collection.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "kebab-case", deny_unknown_fields)]
enum ShareChange {
    /// Share the collection with a principal that has no share yet.
    #[schemars(extend("maxProperties" = 3))]
    Share {
        /// User or group to share with.
        principal: SharePrincipal,
        /// Access level to grant.
        access: ShareAccess,
    },
    /// Adjust the effective ACL for one reviewed direct share.
    #[schemars(extend("maxProperties" = 3))]
    SetAccess {
        /// User or group of the existing share.
        principal: SharePrincipal,
        /// New access level.
        access: ShareAccess,
    },
    /// Remove the share of a principal.
    #[schemars(extend("maxProperties" = 2))]
    Unshare {
        /// User or group whose share to remove.
        principal: SharePrincipal,
    },
}

impl ShareChange {
    fn principal(&self) -> &SharePrincipal {
        match self {
            Self::Share { principal, .. }
            | Self::SetAccess { principal, .. }
            | Self::Unshare { principal } => principal,
        }
    }

    fn body(&self) -> String {
        let href = self.principal().href();
        let href = quick_xml::escape::escape(href.as_str());
        let entry = match self {
            Self::Share { access, .. } | Self::SetAccess { access, .. } => {
                let mode = if *access == ShareAccess::ReadWrite {
                    "<o:read-write/>"
                } else {
                    ""
                };
                format!("<o:set><d:href>{href}</d:href>{mode}</o:set>")
            }
            Self::Unshare { .. } => format!("<o:remove><d:href>{href}</d:href></o:remove>"),
        };
        format!(r#"<o:share xmlns:o="{OC}" xmlns:d="{DAV}">{entry}</o:share>"#)
    }
}

/// A change to the public link of a calendar.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
enum PublicationChange {
    /// Publish the calendar at a public link.
    #[schemars(extend("maxProperties" = 1))]
    Publish {},
    /// Remove the public link of the calendar.
    #[schemars(extend("maxProperties" = 1))]
    Unpublish {},
}

impl PublicationChange {
    fn publishes(&self) -> bool {
        matches!(self, Self::Publish {})
    }
}

/// A share change or a publication change to a calendar.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged)]
enum CollectionAccessChange {
    Share(ShareChange),
    Publication(PublicationChange),
}

impl CollectionAccessChange {
    fn body(&self) -> String {
        match self {
            Self::Share(change) => change.body(),
            Self::Publication(change) => {
                let element = if change.publishes() {
                    "publish-calendar"
                } else {
                    "unpublish-calendar"
                };
                format!(r#"<s:{element} xmlns:s="{SERVER}"/>"#)
            }
        }
    }
}

/// A reviewed share or publication change to a Nextcloud calendar.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarAccessUpdate {
    /// Local calendar ID.
    #[schemars(range(min = 1))]
    collection_id: i64,
    /// Change to preview or apply.
    change: CollectionAccessChange,
    /// Omit for a preview. Apply the identical change with its token within ten minutes.
    #[schemars(length(max = 96))]
    review: Option<String>,
}

/// A reviewed share change to a Nextcloud address book.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContactsAccessUpdate {
    /// Local address book ID.
    #[schemars(range(min = 1))]
    collection_id: i64,
    /// Change to preview or apply.
    change: ShareChange,
    /// Omit for a preview. Apply the identical change with its token within ten minutes.
    #[schemars(length(max = 96))]
    review: Option<String>,
}

/// The live shares and publication of a Nextcloud collection.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollectionAccess {
    /// Local calendar or address book ID.
    collection_id: i64,
    /// Whether the provider lets the signed-in provider user change shares or publication.
    can_manage_access: bool,
    /// Explicit local user and group grants. Null when the provider did not report them.
    #[schemars(length(max = 200))]
    shares: Option<Vec<CollectionShare>>,
    /// Number of other provider share entries that cannot be changed by this tool.
    other_shares: usize,
    /// Calendar publication when the provider reports its state.
    publication: Option<Publication>,
}

/// One direct share of a collection.
#[derive(Serialize, JsonSchema)]
struct CollectionShare {
    /// User or group of the share.
    principal: SharePrincipal,
    /// Access level of the share.
    access: ShareAccess,
}

/// The public link state of a calendar.
#[derive(Clone, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Publication {
    /// Whether the provider allows publishing this calendar.
    can_publish: bool,
    /// Whether the calendar has a public link.
    published: bool,
    /// Provider-supplied public link. Treat it as sensitive untrusted data.
    untrusted_url: Option<String>,
}

/// The outcome of a share or publication change.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollectionAccessUpdate {
    /// Local calendar or address book ID.
    collection_id: i64,
    /// Outcome of the request.
    state: AccessState,
    /// One short-lived token bound to the exact collection, live state, and requested change.
    review: Option<String>,
    /// HTTP status from the provider, when it answered.
    provider_status: Option<u16>,
    /// Current shares and publication, when the server read them.
    access: Option<CollectionAccess>,
    /// Whether the server queued a refresh of the service.
    refresh: WriteRefresh,
}

/// The outcome of a share or publication request.
///
/// - `review-required`: preview only. Send the same change again with `review` to apply it.
/// - `unchanged`: the collection already has the requested state.
/// - `stale`: the review token expired or the collection changed. Preview the change again.
/// - `confirmed`: the provider applied the change, and a new read confirms it.
/// - `rejected`: the provider refused the change.
/// - `uncertain`: the outcome is unknown.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum AccessState {
    ReviewRequired,
    Unchanged,
    Stale,
    Confirmed,
    Rejected,
    /// Read the collection access again before attempting another change.
    Uncertain,
}

pub(super) struct Connection {
    pub(super) target: ConfiguredTarget,
    endpoint: Url,
    pub(super) collection: Url,
    owner_path: String,
    pub(super) dav: Dav,
}

impl Connection {
    pub(super) async fn lookup(
        server: &Server,
        db: &SqlitePool,
        user: i64,
        kind: Kind,
        id: i64,
    ) -> Result<Self, ApiError> {
        let target = configured(db, kind, None, Some(id)).await?;
        let site = target
            .nextcloud_site_url
            .as_deref()
            .ok_or_else(unsupported)?;
        let (_, endpoint) = nextcloud_urls(site)?;
        let saved = transport::service_url(&target.service_url).map_err(unavailable)?;
        let collection = target.collection_url.as_deref().ok_or_else(not_found)?;
        let collection = transport::service_url(collection).map_err(unavailable)?;
        if saved != endpoint || collection.origin() != endpoint.origin() {
            return Err(unsupported());
        }
        let home = match kind {
            Kind::Caldav => "calendars/",
            Kind::Carddav => "addressbooks/users/",
        };
        let prefix = format!("{}{home}", endpoint.path());
        let Some((owner, name)) = collection
            .path()
            .strip_prefix(&prefix)
            .map(|path| path.strip_suffix('/').unwrap_or(path))
            .and_then(|path| path.split_once('/'))
        else {
            return Err(unsupported());
        };
        if owner.is_empty() || name.is_empty() || name.contains('/') {
            return Err(unsupported());
        }
        let owner_path = format!("{}principals/users/{owner}", endpoint.path());
        let dav = target.client(&server.store, user, kind)?;
        Ok(Self {
            target,
            endpoint,
            collection,
            owner_path,
            dav,
        })
    }

    async fn snapshot(&self, kind: Kind) -> Result<Snapshot, ApiError> {
        let response = self
            .dav
            .read_properties(&self.collection, ACCESS_PROPERTIES)
            .await
            .map_err(unavailable)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(not_found());
        }
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(unsupported());
        }
        let row = self
            .dav
            .capability_row(&self.collection, response)
            .await
            .map_err(unavailable)?;
        let props = ReportedProperties::from_row(Some(&row)).map_err(unavailable)?;
        if !self.owns_collection(kind, &props) {
            return Err(unsupported());
        }
        let can_manage = props
            .get(DAV, "current-user-privilege-set")
            .is_some_and(|node| {
                node.children
                    .iter()
                    .filter(|entry| entry.is(DAV, "privilege"))
                    .any(|entry| {
                        entry.child(DAV, "write-acl").is_some() || entry.child(DAV, "all").is_some()
                    })
            });
        let shares = props
            .get(OC, "invite")
            .map(parse_shares)
            .transpose()
            .map_err(unavailable)?;
        let publication = if kind == Kind::Caldav {
            self.publication(&props)
        } else {
            None
        };
        let modes = props.get(SERVER, "allowed-sharing-modes");
        let share_allowed = kind == Kind::Carddav
            || modes.is_none_or(|node| node.child(SERVER, "can-be-shared").is_some());
        let etag = props
            .get(DAV, "getetag")
            .and_then(|node| node.value().ok())
            .and_then(transport::strong_etag)
            .map(str::to_owned);
        Ok(Snapshot {
            can_manage,
            share_allowed,
            shares,
            publication,
            etag,
        })
    }

    pub(super) fn owns_collection(&self, kind: Kind, props: &ReportedProperties<'_>) -> bool {
        let (namespace, name) = kind.resource_type();
        props.get(DAV, "resourcetype").is_some_and(|node| {
            node.child(DAV, "collection").is_some() && node.child(namespace, name).is_some()
        }) && ["owner", "current-user-principal"]
            .iter()
            .all(|name| props.get(DAV, name).is_some_and(|node| self.is_owner(node)))
    }

    fn is_owner(&self, node: &Node) -> bool {
        node.required(DAV, "href")
            .and_then(Node::value)
            .ok()
            .and_then(|href| self.endpoint.join(href).ok())
            .and_then(|url| transport::service_url(url.as_str()).ok())
            .is_some_and(|url| {
                url.origin() == self.endpoint.origin()
                    && url.path().strip_suffix('/').unwrap_or(url.path()) == self.owner_path
            })
    }

    fn publication(&self, props: &ReportedProperties<'_>) -> Option<Publication> {
        let modes = props.get(SERVER, "allowed-sharing-modes")?;
        let can_publish = modes.child(SERVER, "can-be-published").is_some();
        let (code, node) = props.values.get(&(SERVER, "publish-url"))?;
        match code {
            404 => Some(Publication {
                can_publish,
                published: false,
                untrusted_url: None,
            }),
            200 => {
                let public_root = self.endpoint.join("public-calendars/").ok()?;
                let href = node.required(DAV, "href").ok()?.value().ok()?;
                let url = self.dav.object_url(&public_root, href).ok()?;
                Some(Publication {
                    can_publish,
                    published: true,
                    untrusted_url: Some(url.to_string()),
                })
            }
            _ => None,
        }
    }

    async fn principal_exists(&self, principal: &SharePrincipal) -> Result<(), ApiError> {
        let (kind, id) = principal.parts();
        let owner_segment = self.owner_path.rsplit('/').next().unwrap_or_default();
        // Principal hrefs can escape an account ID that is supplied here as plain text.
        let mut decoded_owner = url::form_urlencoded::parse(owner_segment.as_bytes());
        if kind == "users"
            && let Some((owner, value)) = decoded_owner.next()
            && value.is_empty()
            && decoded_owner.next().is_none()
            && owner.eq_ignore_ascii_case(id)
        {
            return Err(invalid(
                "Choose a Nextcloud recipient other than the collection owner.",
            ));
        }
        let root = self
            .endpoint
            .join(&format!("principals/{kind}/"))
            .map_err(|error| unavailable(error.into()))?;
        let url = self
            .dav
            .collection_child_url(&root, id)
            .map_err(unavailable)?;
        let response = self
            .dav
            .read_properties(&url, PRINCIPAL_PROPERTIES)
            .await
            .map_err(unavailable)?;
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(not_found());
        }
        let row = self
            .dav
            .capability_row(&url, response)
            .await
            .map_err(unavailable)?;
        let props = ReportedProperties::from_row(Some(&row)).map_err(unavailable)?;
        if !props
            .get(DAV, "resourcetype")
            .is_some_and(|node| node.child(DAV, "principal").is_some())
        {
            return Err(not_found());
        }
        Ok(())
    }
}

fn unsupported() -> ApiError {
    ApiError(StatusCode::FORBIDDEN, "This operation requires an owned Nextcloud collection with the required provider capability.".into())
}

fn parse_shares(node: &Node) -> Result<BTreeMap<String, ShareAccess>> {
    ensure!(
        node.text.trim().is_empty() && node.children.len() <= MAX_SHARES + 1,
        "invalid Nextcloud share list"
    );
    let mut shares = BTreeMap::new();
    for entry in &node.children {
        if entry.is(OC, "organizer") {
            continue;
        }
        ensure!(
            entry.is(OC, "user") && shares.len() < MAX_SHARES,
            "unexpected Nextcloud share entry"
        );
        let href = entry.required(DAV, "href")?.value()?;
        ensure!(
            !href.is_empty() && href.len() <= 512,
            "invalid share identity"
        );
        let access = entry.required(OC, "access")?;
        let [mode] = access.children.as_slice() else {
            anyhow::bail!("ambiguous Nextcloud share access")
        };
        let role = if mode.is(OC, "read") {
            ShareAccess::ReadOnly
        } else if mode.is(OC, "read-write") {
            ShareAccess::ReadWrite
        } else {
            anyhow::bail!("unrecognized Nextcloud share access");
        };
        ensure!(
            shares.insert(href.to_owned(), role).is_none(),
            "duplicate Nextcloud share"
        );
    }
    Ok(shares)
}

#[derive(Serialize)]
struct Snapshot {
    can_manage: bool,
    share_allowed: bool,
    shares: Option<BTreeMap<String, ShareAccess>>,
    publication: Option<Publication>,
    etag: Option<String>,
}

impl Snapshot {
    fn view(&self, collection_id: i64) -> CollectionAccess {
        let shares = self.shares.as_ref().map(|shares| {
            shares
                .iter()
                .filter_map(|(href, &access)| {
                    SharePrincipal::from_href(href)
                        .map(|principal| CollectionShare { principal, access })
                })
                .collect::<Vec<_>>()
        });
        let other_shares =
            self.shares.as_ref().map_or(0, BTreeMap::len) - shares.as_ref().map_or(0, Vec::len);
        CollectionAccess {
            collection_id,
            can_manage_access: self.can_manage
                && (self.share_allowed && self.shares.is_some()
                    || self
                        .publication
                        .as_ref()
                        .is_some_and(|status| status.can_publish)),
            shares,
            other_shares,
            publication: self.publication.clone(),
        }
    }

    fn changed(&self, change: &CollectionAccessChange) -> Result<bool, ApiError> {
        if !self.can_manage {
            return Err(unsupported());
        }
        match change {
            CollectionAccessChange::Share(change) => {
                let roster = self
                    .shares
                    .as_ref()
                    .filter(|_| self.share_allowed)
                    .ok_or_else(unsupported)?;
                let current = roster.get(&change.principal().href());
                match (change, current) {
                    (ShareChange::Share { .. }, Some(_)) => Err(invalid(
                        "This principal already has a share. Use set-access to change its role.",
                    )),
                    (ShareChange::Share { .. }, None) => Ok(true),
                    (ShareChange::SetAccess { access, .. }, Some(current)) => Ok(access != current),
                    (ShareChange::SetAccess { .. }, None) => Err(not_found()),
                    (ShareChange::Unshare { .. }, _) => Ok(current.is_some()),
                }
            }
            CollectionAccessChange::Publication(change) => {
                let status = self
                    .publication
                    .as_ref()
                    .filter(|status| status.can_publish)
                    .ok_or_else(unsupported)?;
                Ok(status.published != change.publishes())
            }
        }
    }

    fn confirms(&self, after: &Self, change: &CollectionAccessChange) -> bool {
        match change {
            CollectionAccessChange::Share(change) => {
                let Some(mut expected) = self.shares.clone() else {
                    return false;
                };
                let href = change.principal().href();
                match change {
                    ShareChange::Share { access, .. } | ShareChange::SetAccess { access, .. } => {
                        expected.insert(href, *access);
                    }
                    ShareChange::Unshare { .. } => {
                        expected.remove(&href);
                    }
                }
                after.shares.as_ref() == Some(&expected) && self.publication == after.publication
            }
            CollectionAccessChange::Publication(change) => {
                after
                    .publication
                    .as_ref()
                    .is_some_and(|value| value.published == change.publishes())
                    && self.shares == after.shares
            }
        }
    }
}

pub(super) fn now() -> Result<u64, ApiError> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(ApiError::internal)?
        .as_secs())
}

fn review_digest(
    connection: &Connection,
    kind: Kind,
    collection_id: i64,
    generation: i64,
    snapshot: &Snapshot,
    change: &CollectionAccessChange,
) -> Result<[u8; 32], ApiError> {
    let identity = (
        kind,
        collection_id,
        generation,
        connection.target.service_id,
        connection.target.nextcloud_account_id,
        connection.collection.as_str(),
        connection.endpoint.as_str(),
    );
    let data = serde_json::to_vec(&(identity, snapshot, change)).map_err(ApiError::internal)?;
    let mut hash = Sha256::new();
    hash.update(
        (connection
            .target
            .account
            .secret
            .as_deref()
            .unwrap_or_default()
            .len() as u64)
            .to_be_bytes(),
    );
    hash.update(
        connection
            .target
            .account
            .secret
            .as_deref()
            .unwrap_or_default(),
    );
    hash.update(data);
    Ok(hash.finalize().into())
}

pub(super) fn issue_review(
    server: &Server,
    user: i64,
    scope: &str,
    digest: &[u8; 32],
) -> Result<String, ApiError> {
    let mut record = [0; 40];
    record[..8].copy_from_slice(&(now()? + REVIEW_SECONDS).to_be_bytes());
    record[8..].copy_from_slice(digest);
    let sealed =
        secrets::seal(server.store.root(), user, scope, &record).map_err(ApiError::internal)?;
    Ok(URL_SAFE_NO_PAD.encode(sealed))
}

pub(super) fn read_review(
    server: &Server,
    user: i64,
    scope: &str,
    token: &str,
) -> Option<(u64, [u8; 32])> {
    if token.len() != 92 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(token).ok()?;
    let record = secrets::open(server.store.root(), user, scope, &bytes).ok()?;
    let record: [u8; 40] = record.try_into().ok()?;
    Some((
        u64::from_be_bytes(record[..8].try_into().ok()?),
        record[8..].try_into().ok()?,
    ))
}

pub(crate) async fn read(
    server: &Server,
    user: i64,
    kind: Kind,
    input: CollectionAccessRequest,
) -> Result<CollectionAccess, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let connection =
        Connection::lookup(server, &mailbox.db, user, kind, input.collection_id).await?;
    Ok(connection.snapshot(kind).await?.view(input.collection_id))
}

pub(crate) async fn update_calendar(
    server: &Server,
    user: i64,
    input: CalendarAccessUpdate,
) -> Result<CollectionAccessUpdate, ApiError> {
    update(
        server,
        user,
        Kind::Caldav,
        input.collection_id,
        input.change,
        input.review,
    )
    .await
}

pub(crate) async fn update_contacts(
    server: &Server,
    user: i64,
    input: ContactsAccessUpdate,
) -> Result<CollectionAccessUpdate, ApiError> {
    update(
        server,
        user,
        Kind::Carddav,
        input.collection_id,
        CollectionAccessChange::Share(input.change),
        input.review,
    )
    .await
}

async fn update(
    server: &Server,
    user: i64,
    kind: Kind,
    collection_id: i64,
    change: CollectionAccessChange,
    review: Option<String>,
) -> Result<CollectionAccessUpdate, ApiError> {
    if let CollectionAccessChange::Share(change) = &change
        && !valid_principal_id(change.principal().parts().1)
    {
        return Err(invalid("Use a local Nextcloud user or group ID."));
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let connection = Connection::lookup(server, db, user, kind, collection_id).await?;
    let mut output = CollectionAccessUpdate {
        collection_id,
        state: AccessState::Stale,
        review: None,
        provider_status: None,
        access: None,
        refresh: WriteRefresh::NotRequested,
    };
    let approved = if let Some(token) = review {
        let Some((expiry, digest)) = read_review(server, user, REVIEW_SCOPE, &token) else {
            return Ok(output);
        };
        if expiry <= now()? {
            return Ok(output);
        }
        Some((expiry, digest))
    } else {
        None
    };
    let _guard = if approved.is_some() {
        Some(collection_lock(&connection.collection).await)
    } else {
        None
    };
    let Some(generation) = write::current_generation(db, &connection.target).await? else {
        return Ok(output);
    };
    let before = connection.snapshot(kind).await?;
    let digest = review_digest(
        &connection,
        kind,
        collection_id,
        generation,
        &before,
        &change,
    )?;
    if let Some((expiry, previous)) = approved
        && (expiry <= now()? || previous != digest)
    {
        return Ok(output);
    }
    if !before.changed(&change)? {
        output.state = AccessState::Unchanged;
        output.access = Some(before.view(collection_id));
        return Ok(output);
    }
    if let CollectionAccessChange::Share(ShareChange::Share { principal, .. }) = &change {
        connection.principal_exists(principal).await?;
        if approved.is_some() {
            let latest = connection.snapshot(kind).await?;
            if review_digest(
                &connection,
                kind,
                collection_id,
                generation,
                &latest,
                &change,
            )? != digest
            {
                return Ok(output);
            }
        }
    }
    let Some((expiry, _)) = approved else {
        output.state = AccessState::ReviewRequired;
        output.access = Some(before.view(collection_id));
        output.review = Some(issue_review(server, user, REVIEW_SCOPE, &digest)?);
        return Ok(output);
    };
    if expiry <= now()?
        || write::current_generation(db, &connection.target).await? != Some(generation)
    {
        return Ok(output);
    }

    let response = connection
        .dav
        .post_collection_access(
            &connection.collection,
            change.body(),
            before.etag.as_deref(),
        )
        .await;
    let status = response.ok().map(|response| response.status());
    output.provider_status = status.map(|value| value.as_u16());
    if let Some(StatusCode::PRECONDITION_FAILED) = status {
        return Ok(output);
    }
    if status
        .is_some_and(|status| status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT)
    {
        output.state = AccessState::Rejected;
        return Ok(output);
    }
    output.state = AccessState::Uncertain;
    if matches!(
        status,
        Some(StatusCode::OK | StatusCode::ACCEPTED | StatusCode::NO_CONTENT)
    ) && let Ok(after) = connection.snapshot(kind).await
        && before.confirms(&after, &change)
    {
        output.state = AccessState::Confirmed;
        output.access = Some(after.view(collection_id));
    }
    output.refresh = write::refresh(server, user, db, &connection.target).await;
    Ok(output)
}

pub(super) async fn collection_lock(url: &Url) -> tokio::sync::MutexGuard<'static, ()> {
    let mut hash = DefaultHasher::new();
    url.origin().hash(&mut hash);
    url.path().trim_end_matches('/').hash(&mut hash);
    ACCESS_LOCKS[hash.finish() as usize % ACCESS_LOCKS.len()]
        .lock()
        .await
}
