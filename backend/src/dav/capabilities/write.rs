use schemars::JsonSchema;
use std::fmt::Write;

use anyhow::Result;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind, invalid, sync,
        transport::{self, Dav, DiscoveryRoot, Node},
    },
};

use super::{CALENDAR, CONTACTS, ConfiguredTarget, DAV, ReportedProperties, configured};

const APPLE: &str = "http://apple.com/ns/ical/";
const RESOURCE_TYPE: &str =
    r#"<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#;

/// Create a calendar or change its properties on the provider.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum CalendarCollectionWrite {
    /// Create a calendar under the home of a CalDAV service.
    #[schemars(extend("maxProperties" = 6))]
    Create {
        /// Local CalDAV service ID.
        #[serde(rename = "serviceId")]
        #[schemars(range(min = 1))]
        service_id: i64,
        /// One path segment under the service's discovered home.
        #[schemars(length(max = 63), extend("pattern" = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$"))]
        slug: String,
        /// Display name of up to 256 bytes.
        #[serde(rename = "displayName")]
        #[schemars(length(min = 1, max = 256))]
        display_name: String,
        /// Description of up to 2048 bytes.
        #[schemars(length(max = 2048))]
        description: Option<String>,
        /// Color as `#RRGGBB`.
        #[schemars(extend("pattern" = "^#[0-9a-fA-F]{6}$"))]
        color: Option<String>,
    },
    /// Change properties of a cached calendar. Send at least one property.
    #[schemars(extend("maxProperties" = 5))]
    Update {
        /// Local calendar ID.
        #[serde(rename = "collectionId")]
        #[schemars(range(min = 1))]
        collection_id: i64,
        /// New display name of up to 256 bytes.
        #[serde(rename = "displayName")]
        #[schemars(length(min = 1, max = 256))]
        display_name: Option<String>,
        /// New description of up to 2048 bytes.
        #[schemars(length(max = 2048))]
        description: Option<String>,
        /// New color as `#RRGGBB`.
        #[schemars(extend("pattern" = "^#[0-9a-fA-F]{6}$"))]
        color: Option<String>,
    },
}

/// Create an address book or change its properties on the provider.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum ContactsCollectionWrite {
    /// Create an address book under the home of a CardDAV service.
    #[schemars(extend("maxProperties" = 5))]
    Create {
        /// Local CardDAV service ID.
        #[serde(rename = "serviceId")]
        #[schemars(range(min = 1))]
        service_id: i64,
        /// One path segment under the service's discovered home.
        #[schemars(length(max = 63), extend("pattern" = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$"))]
        slug: String,
        /// Display name of up to 256 bytes.
        #[serde(rename = "displayName")]
        #[schemars(length(min = 1, max = 256))]
        display_name: String,
        /// Description of up to 2048 bytes.
        #[schemars(length(max = 2048))]
        description: Option<String>,
    },
    /// Change properties of a cached address book. Send at least one property.
    #[schemars(extend("maxProperties" = 4))]
    Update {
        /// Local address book ID.
        #[serde(rename = "collectionId")]
        #[schemars(range(min = 1))]
        collection_id: i64,
        /// New display name of up to 256 bytes.
        #[serde(rename = "displayName")]
        #[schemars(length(min = 1, max = 256))]
        display_name: Option<String>,
        /// New description of up to 2048 bytes.
        #[schemars(length(max = 2048))]
        description: Option<String>,
    },
}

enum Target {
    Create { service_id: i64, slug: String },
    Update { collection_id: i64 },
}

struct Metadata {
    display_name: Option<String>,
    description: Option<String>,
    color: Option<String>,
}

/// The outcome of a collection create or update.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavCollectionWriteResult {
    /// Requested operation.
    operation: CollectionOperation,
    /// Local DAV service ID.
    service_id: i64,
    /// Local collection ID for metadata updates. New collections are indexed by refresh.
    collection_id: Option<i64>,
    /// Requested path segment for a creation.
    slug: Option<String>,
    /// Overall outcome.
    state: WriteState,
    /// HTTP status from the provider, when it answered.
    provider_status: Option<u16>,
    /// Outcome for each requested property.
    #[schemars(length(max = 3))]
    properties: Vec<CollectionPropertyResult>,
    /// Whether the server queued a refresh of the service.
    refresh: WriteRefresh,
}

/// A collection write operation: `create` for a new collection or `update` for property changes.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum CollectionOperation {
    Create,
    Update,
}

/// The overall outcome of a provider write.
///
/// - `confirmed`: the provider confirmed the write.
/// - `collision`: a collection already exists at the requested path.
/// - `rejected`: the provider refused the write.
/// - `uncertain`: the outcome is unknown.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum WriteState {
    Confirmed,
    Collision,
    Rejected,
    /// Refresh and inspect the collection before attempting another write.
    Uncertain,
}

/// The refresh that follows a provider write.
///
/// - `not-requested`: the outcome did not need a refresh.
/// - `queued`: the server queued a refresh job.
/// - `scheduled`: the server could not queue a job. The scheduler runs the refresh later.
/// - `unavailable`: the service changed, so the server did not schedule a refresh.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum WriteRefresh {
    NotRequested,
    Queued,
    Scheduled,
    Unavailable,
}

/// A collection property that a write can set: `displayName`, `description` or the calendar `color`.
#[derive(Clone, Copy, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
enum CollectionProperty {
    DisplayName,
    Description,
    Color,
}

/// The provider outcome for one collection property.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct CollectionPropertyResult {
    /// Requested property.
    property: CollectionProperty,
    /// Outcome for this property.
    state: PropertyState,
    /// Per-property HTTP status from the provider, when present.
    provider_status: Option<u16>,
}

/// The provider outcome for one property.
///
/// - `reported-success`: the provider reported success for this property.
/// - `failed`: the provider reported an error for this property.
/// - `unconfirmed`: the provider did not report an outcome for this property.
#[derive(PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum PropertyState {
    /// The provider reported success for this property. Review the overall state.
    ReportedSuccess,
    Failed,
    Unconfirmed,
}

pub(crate) async fn calendar(
    state: &Server,
    user: i64,
    input: CalendarCollectionWrite,
) -> Result<DavCollectionWriteResult, ApiError> {
    let (to, display_name, description, color) = match input {
        CalendarCollectionWrite::Create {
            service_id,
            slug,
            display_name,
            description,
            color,
        } => (
            Target::Create { service_id, slug },
            Some(display_name),
            description,
            color,
        ),
        CalendarCollectionWrite::Update {
            collection_id,
            display_name,
            description,
            color,
        } => (
            Target::Update { collection_id },
            display_name,
            description,
            color,
        ),
    };
    submit(
        state,
        user,
        Kind::Caldav,
        to,
        Metadata {
            display_name,
            description,
            color,
        },
    )
    .await
}

pub(crate) async fn contacts(
    state: &Server,
    user: i64,
    input: ContactsCollectionWrite,
) -> Result<DavCollectionWriteResult, ApiError> {
    let (to, display_name, description) = match input {
        ContactsCollectionWrite::Create {
            service_id,
            slug,
            display_name,
            description,
        } => (
            Target::Create { service_id, slug },
            Some(display_name),
            description,
        ),
        ContactsCollectionWrite::Update {
            collection_id,
            display_name,
            description,
        } => (Target::Update { collection_id }, display_name, description),
    };
    submit(
        state,
        user,
        Kind::Carddav,
        to,
        Metadata {
            display_name,
            description,
            color: None,
        },
    )
    .await
}

impl CollectionProperty {
    fn xml_name(self, kind: Kind) -> (&'static str, &'static str, &'static str) {
        match (self, kind) {
            (Self::DisplayName, _) => (DAV, "displayname", "d"),
            (Self::Description, Kind::Caldav) => (CALENDAR, "calendar-description", "c"),
            (Self::Description, Kind::Carddav) => (CONTACTS, "addressbook-description", "a"),
            (Self::Color, _) => (APPLE, "calendar-color", "i"),
        }
    }
}

impl Metadata {
    fn validated(&self) -> Result<Vec<(CollectionProperty, &str)>, ApiError> {
        let mut properties = Vec::new();
        if let Some(value) = self.display_name.as_deref() {
            if value.is_empty()
                || value.len() > 256
                || value.trim().is_empty()
                || !value
                    .chars()
                    .all(|ch| !ch.is_control() && transport::xml_character(ch))
            {
                return Err(invalid(
                    "Use a valid collection display name up to 256 bytes.",
                ));
            }
            properties.push((CollectionProperty::DisplayName, value));
        }
        if let Some(value) = self.description.as_deref() {
            if value.len() > 2048
                || !value.chars().all(|ch| {
                    (!ch.is_control() || matches!(ch, '\n' | '\t')) && transport::xml_character(ch)
                })
            {
                return Err(invalid(
                    "Use a valid collection description up to 2048 bytes.",
                ));
            }
            properties.push((CollectionProperty::Description, value));
        }
        if let Some(value) = self.color.as_deref() {
            if value.len() != 7
                || !value.starts_with('#')
                || !value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
            {
                return Err(invalid("Use a six-digit hexadecimal calendar color."));
            }
            properties.push((CollectionProperty::Color, value));
        }
        if properties.is_empty() {
            return Err(invalid("Supply at least one collection property."));
        }
        Ok(properties)
    }
}

fn write_body(kind: Kind, create: bool, metadata: &[(CollectionProperty, &str)]) -> String {
    let root = match (kind, create) {
        (Kind::Caldav, true) => "c:mkcalendar",
        (Kind::Carddav, true) => "d:mkcol",
        (_, false) => "d:propertyupdate",
    };
    let mut body = format!(
        r#"<{root} xmlns:d="{DAV}" xmlns:c="{CALENDAR}" xmlns:a="{CONTACTS}" xmlns:i="{APPLE}"><d:set><d:prop>"#
    );
    if create && kind == Kind::Carddav {
        body.push_str("<d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>");
    }
    for (property, value) in metadata {
        let (_, name, prefix) = property.xml_name(kind);
        let value = quick_xml::escape::escape(*value);
        write!(&mut body, "<{prefix}:{name}>{value}</{prefix}:{name}>").expect("write to string");
    }
    write!(&mut body, "</d:prop></d:set></{root}>").expect("write to string");
    body
}

async fn submit(
    server: &Server,
    user: i64,
    kind: Kind,
    target: Target,
    metadata: Metadata,
) -> Result<DavCollectionWriteResult, ApiError> {
    let fields = metadata.validated()?;
    let (service_id, collection_id, slug) = match target {
        Target::Create { service_id, slug } => {
            if !valid_slug(&slug) {
                return Err(invalid(
                    "Use one collection slug of 1 to 63 letters, digits, hyphens or underscores, starting with a letter or digit.",
                ));
            }
            (Some(service_id), None, Some(slug))
        }
        Target::Update { collection_id } => (None, Some(collection_id), None),
    };
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let service = configured(db, kind, service_id, collection_id).await?;
    let dav = service.client(&server.store, user, kind)?;
    let url = if let Some(slug) = slug.as_deref() {
        let root = dav.discover_root().await.map_err(super::unavailable)?;
        let DiscoveryRoot::Homes(homes) = root else {
            return Err(home_required());
        };
        let [home] = homes.as_slice() else {
            return Err(home_required());
        };
        dav.collection_child_url(home, slug)
            .map_err(super::unavailable)?
    } else {
        let saved = service
            .collection_url
            .as_deref()
            .ok_or_else(crate::dav::not_found)?;
        let url = transport::service_url(saved).map_err(super::unavailable)?;
        if !is_collection(&dav, kind, &url)
            .await
            .map_err(super::unavailable)?
        {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "The provider did not verify this collection. Refresh before updating it.".into(),
            ));
        }
        url
    };
    if !still_configured(db, &service).await? {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "The DAV service or collection changed. Refresh before writing.".into(),
        ));
    }

    let create = slug.is_some();
    let mut result = DavCollectionWriteResult {
        operation: if create {
            CollectionOperation::Create
        } else {
            CollectionOperation::Update
        },
        service_id: service.service_id,
        collection_id,
        slug,
        state: WriteState::Uncertain,
        provider_status: None,
        properties: fields
            .iter()
            .map(|(property, _)| CollectionPropertyResult {
                property: *property,
                state: PropertyState::Unconfirmed,
                provider_status: None,
            })
            .collect(),
        refresh: WriteRefresh::NotRequested,
    };
    if let Ok(response) = dav
        .write_collection(&url, create, write_body(kind, create, &fields))
        .await
    {
        result.provider_status = Some(response.status().as_u16());
        result.state = interpret(&dav, kind, &url, create, response, &mut result.properties).await;
    }
    if matches!(result.state, WriteState::Confirmed | WriteState::Uncertain) {
        result.refresh = refresh(server, user, db, &service).await;
    }
    Ok(result)
}

fn valid_slug(slug: &str) -> bool {
    slug.len() <= 63
        && slug
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && slug
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn home_required() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "This service does not advertise exactly one DAV home.".into(),
    )
}

async fn is_collection(dav: &Dav, kind: Kind, url: &Url) -> Result<bool> {
    let response = dav.read_properties(url, RESOURCE_TYPE).await?;
    if response.status() != StatusCode::MULTI_STATUS {
        return Ok(false);
    }
    let row = dav.capability_row(url, response).await?;
    let reported = ReportedProperties::from_row(Some(&row))?;
    let (namespace, name) = kind.resource_type();
    Ok(reported.get(DAV, "resourcetype").is_some_and(|node| {
        node.child(DAV, "collection").is_some() && node.child(namespace, name).is_some()
    }))
}

async fn interpret(
    dav: &Dav,
    kind: Kind,
    url: &Url,
    create: bool,
    response: reqwest::Response,
    properties: &mut [CollectionPropertyResult],
) -> WriteState {
    let status = response.status();
    match status {
        StatusCode::MULTI_STATUS => {
            if let Ok(row) = dav.capability_row(url, response).await
                && let Ok(state) = report_status(kind, &row, properties)
            {
                if create && matches!(state, WriteState::Confirmed) {
                    return WriteState::Uncertain;
                }
                return state;
            }
        }
        StatusCode::CREATED if create => {
            let from_body = match dav.collection_creation_status(response).await {
                Ok(Some(row)) => report_status(kind, &row, properties).ok(),
                Ok(None) => Some(WriteState::Confirmed),
                Err(_) => None,
            };
            if matches!(from_body, Some(WriteState::Confirmed))
                && matches!(is_collection(dav, kind, url).await, Ok(true))
            {
                for item in properties {
                    item.state = PropertyState::ReportedSuccess;
                }
                return WriteState::Confirmed;
            }
        }
        StatusCode::PRECONDITION_FAILED if create => return WriteState::Collision,
        status if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT => {
            if create && let Ok(Some(row)) = dav.collection_creation_status(response).await {
                let _ = report_status(kind, &row, properties);
            }
            return WriteState::Rejected;
        }
        _ => {}
    }
    WriteState::Uncertain
}

fn report_status(
    kind: Kind,
    row: &Node,
    properties: &mut [CollectionPropertyResult],
) -> Result<WriteState> {
    let reported = ReportedProperties::from_row(Some(row))?;
    let response_error = row.child(DAV, "error").is_some();
    for result in properties.iter_mut() {
        let (namespace, name, _) = result.property.xml_name(kind);
        let status = reported
            .values
            .get(&(namespace, name))
            .map(|&(code, _)| code);
        result.provider_status = status;
        result.state = match status {
            Some(200 | 201 | 204) => PropertyState::ReportedSuccess,
            Some(400..=599) => PropertyState::Failed,
            _ => PropertyState::Unconfirmed,
        };
    }
    let resource_failed = reported
        .resource_status
        .is_some_and(|code| (400..=599).contains(&code));
    let resource_ok = reported.resource_status.is_none_or(|code| code == 200);
    let type_failed = reported
        .values
        .get(&(DAV, "resourcetype"))
        .is_some_and(|(code, _)| (400..=599).contains(code));
    let all_reported = properties
        .iter()
        .all(|item| item.state == PropertyState::ReportedSuccess);
    let all_failed = properties
        .iter()
        .all(|item| item.state == PropertyState::Failed);
    let no_success = properties
        .iter()
        .all(|item| item.state != PropertyState::ReportedSuccess);
    Ok(
        if resource_ok && !response_error && !type_failed && all_reported {
            WriteState::Confirmed
        } else if all_failed || ((resource_failed || type_failed) && no_success) {
            WriteState::Rejected
        } else {
            WriteState::Uncertain
        },
    )
}

async fn still_configured(db: &SqlitePool, service: &ConfiguredTarget) -> Result<bool, ApiError> {
    Ok(current_generation(db, service).await?.is_some())
}

pub(super) async fn current_generation(
    db: &SqlitePool,
    service: &ConfiguredTarget,
) -> Result<Option<i64>, ApiError> {
    sqlx::query_scalar(
        "SELECT s.generation FROM accounts s WHERE s.id=? AND s.url=? AND s.secret=?
         AND s.parent_id IS ?
         AND (? IS NULL OR EXISTS(
           SELECT 1 FROM collections c WHERE c.id=? AND c.account_id=s.id AND c.url=?))",
    )
    .bind(service.service_id)
    .bind(&service.service_url)
    .bind(&service.account.secret)
    .bind(service.account.parent_id)
    .bind(service.collection_id)
    .bind(service.collection_id)
    .bind(&service.collection_url)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)
}

pub(super) async fn refresh(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    service: &ConfiguredTarget,
) -> WriteRefresh {
    // Fence a pre-write snapshot and keep the refresh due even for manual-only services.
    let result = sqlx::query_scalar(
        "UPDATE accounts SET generation=generation+1,next_sync_at=?
         WHERE id=? AND url=? AND secret=? RETURNING generation",
    )
    .bind(sync::EDIT_REFRESH_DUE)
    .bind(service.service_id)
    .bind(&service.service_url)
    .bind(&service.account.secret)
    .fetch_optional(db)
    .await;
    let Ok(Some(generation)) = result else {
        return WriteRefresh::Unavailable;
    };
    match sync::enqueue_after_edit(
        &server.store,
        &server.queue,
        user,
        service.service_id,
        generation,
    )
    .await
    {
        Ok(()) => WriteRefresh::Queued,
        Err(_) => WriteRefresh::Scheduled,
    }
}
