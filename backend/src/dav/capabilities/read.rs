use schemars::JsonSchema;
use std::collections::HashMap;

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use sqlx::{SqlitePool, types::Json};
use url::Url;

use crate::{api::ApiError, storage::Store};

use super::{DAV, DavCapabilities, DavPropertyStatus, ReportedProperties, configured, probe, text};
use crate::dav::{
    Kind, content, invalid, not_found,
    transport::{self, Dav, RemoteObject},
};

const MAX_RESULTS: usize = 100;
const MAX_EXPORT: usize = 256 * 1024;
const OBJECT_REQUEST: &str = r#"<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:getetag/><d:getcontenttype/><d:getcontentlength/></d:prop></d:propfind>"#;
const OBJECT_PROPERTIES: &[&str] = &[
    "displayname",
    "getetag",
    "getcontenttype",
    "getcontentlength",
];

/// A live read from the DAV provider.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum DavReadRequest {
    /// Discover collections that the configured service advertises.
    Discover {
        /// Local DAV service ID.
        #[serde(rename = "serviceId")]
        #[schemars(range(min = 1))]
        service_id: i64,
    },
    /// Fetch the supported properties of one known resource.
    Properties {
        /// Resource to read.
        target: DavReadTarget,
    },
    /// List provider objects in a known collection using a fixed DAV report.
    Inventory {
        /// Local calendar or address book ID.
        #[serde(rename = "collectionId")]
        #[schemars(range(min = 1))]
        collection_id: i64,
    },
    /// Fetch a known iCalendar or vCard object from the provider.
    Export {
        /// Local object ID.
        #[serde(rename = "objectId")]
        #[schemars(range(min = 1))]
        object_id: i64,
    },
}

/// A known local DAV resource.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum DavReadTarget {
    /// A DAV service.
    Service {
        /// Local DAV service ID.
        #[schemars(range(min = 1))]
        id: i64,
    },
    /// A calendar or address book.
    Collection {
        /// Local collection ID.
        #[schemars(range(min = 1))]
        id: i64,
    },
    /// A calendar object or contact.
    Object {
        /// Local object ID.
        #[schemars(range(min = 1))]
        id: i64,
    },
}

/// The result of a live provider read.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase")]
pub(crate) enum DavReadResult {
    /// Collections that the service advertises.
    Discover {
        /// Protocol of the service.
        kind: Kind,
        /// Local DAV service ID.
        #[serde(rename = "serviceId")]
        service_id: i64,
        /// Up to 100 collections.
        #[schemars(length(max = 100))]
        collections: Vec<DiscoveredDavCollection>,
        /// Whether the provider advertised more than 100 collections.
        truncated: bool,
    },
    /// Properties of one resource.
    Properties {
        /// Resource that the server read.
        target: DavReadTarget,
        /// Provider-supplied property values are untrusted.
        #[serde(rename = "untrustedProperties")]
        untrusted_properties: DavReadProperties,
    },
    /// Objects that the provider lists in the collection.
    Inventory {
        /// Protocol of the collection.
        kind: Kind,
        /// Local calendar or address book ID.
        #[serde(rename = "collectionId")]
        collection_id: i64,
        /// Up to 100 objects.
        #[schemars(length(max = 100))]
        objects: Vec<DavInventoryObject>,
        /// Whether the provider listed more than 100 objects.
        truncated: bool,
    },
    /// The provider copy of one object.
    Export {
        /// Local object ID.
        #[serde(rename = "objectId")]
        object_id: i64,
        /// Document format.
        format: DavExportFormat,
        /// Provider ETag of the fetched copy, when present.
        etag: Option<String>,
        /// Raw iCalendar or vCard text from the provider. Treat it as untrusted data.
        #[serde(rename = "untrustedContent")]
        #[schemars(length(max = 262_144))]
        untrusted_content: String,
    },
}

/// A collection that the provider advertises.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscoveredDavCollection {
    /// Local ID if this collection has already been indexed.
    collection_id: Option<i64>,
    /// Untrusted display name supplied by the provider.
    name: String,
    /// Untrusted display color supplied by the provider, when set.
    color: Option<String>,
    /// Whether the provider advertises any write privilege.
    writable: bool,
}

/// An object that the provider lists in a collection.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavInventoryObject {
    /// Local ID if this object has already been indexed.
    object_id: Option<i64>,
    /// Opaque ETag supplied by the provider.
    etag: Option<String>,
}

/// The format of an exported document: `icalendar` or `vcard`.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DavExportFormat {
    Icalendar,
    Vcard,
}

/// Capabilities of a service or collection, or the properties of an object.
#[derive(Serialize, JsonSchema)]
#[serde(untagged)]
pub(crate) enum DavReadProperties {
    Capability(Box<DavCapabilities>),
    Object(DavObjectProperties),
}

/// WebDAV properties of one calendar object or contact.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavObjectProperties {
    /// Protocol of the object.
    kind: Kind,
    /// HTTP status of the PROPFIND request.
    propfind_status: u16,
    /// A resource-level status inside a multistatus response, when present.
    resource_status: Option<u16>,
    /// Answer for each requested property.
    properties: Vec<DavPropertyStatus>,
    /// Display name, when reported.
    display_name: Option<String>,
    /// ETag, when reported.
    etag: Option<String>,
    /// Media type, when reported.
    content_type: Option<String>,
    /// Size in bytes, when reported.
    content_length: Option<u64>,
}

pub(crate) async fn query(
    store: &Store,
    user: i64,
    kind: Kind,
    request: DavReadRequest,
) -> Result<DavReadResult, ApiError> {
    match request {
        DavReadRequest::Discover { service_id } => discover(store, user, kind, service_id).await,
        DavReadRequest::Inventory { collection_id } => {
            inventory(store, user, kind, collection_id).await
        }
        DavReadRequest::Properties { target } => properties(store, user, kind, target).await,
        DavReadRequest::Export { object_id } => export(store, user, kind, object_id).await,
    }
}

fn provider_error(_: impl std::fmt::Display) -> ApiError {
    ApiError(
        StatusCode::BAD_GATEWAY,
        "The DAV provider read could not be completed.".into(),
    )
}

async fn discover(
    store: &Store,
    user: i64,
    kind: Kind,
    service_id: i64,
) -> Result<DavReadResult, ApiError> {
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let target = configured(&mailbox.db, kind, Some(service_id), None).await?;
    let dav = target.client(store, user, kind)?;
    let mut collections = dav.discover().await.map_err(provider_error)?;
    let truncated = collections.len() > MAX_RESULTS;
    collections.truncate(MAX_RESULTS);
    let ids = local_ids(
        &mailbox.db,
        "SELECT url,id FROM collections WHERE account_id=? AND url IN (SELECT value FROM json_each(?))",
        service_id,
        collections.iter().map(|collection| &collection.url),
    ).await?;
    Ok(DavReadResult::Discover {
        kind,
        service_id,
        collections: collections
            .into_iter()
            .map(|collection| DiscoveredDavCollection {
                collection_id: ids.get(collection.url.as_str()).copied(),
                name: collection.name,
                color: collection.color,
                writable: collection.writable,
            })
            .collect(),
        truncated,
    })
}

async fn inventory(
    store: &Store,
    user: i64,
    kind: Kind,
    collection_id: i64,
) -> Result<DavReadResult, ApiError> {
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let target = configured(&mailbox.db, kind, None, Some(collection_id)).await?;
    let url = target.collection_url.as_deref().ok_or_else(not_found)?;
    let url = transport::service_url(url).map_err(provider_error)?;
    let dav = target.client(store, user, kind)?;
    let mut objects = dav.inventory(&url).await.map_err(provider_error)?;
    let truncated = objects.len() > MAX_RESULTS;
    objects.truncate(MAX_RESULTS);
    let ids = local_ids(
        &mailbox.db,
        "SELECT url,id FROM items WHERE collection_id=? AND url IN (SELECT value FROM json_each(?))",
        collection_id,
        objects.iter().map(|object| &object.url),
    ).await?;
    Ok(DavReadResult::Inventory {
        kind,
        collection_id,
        objects: objects
            .into_iter()
            .map(|object| DavInventoryObject {
                object_id: ids.get(object.url.as_str()).copied(),
                etag: object.etag,
            })
            .collect(),
        truncated,
    })
}

async fn local_ids<'a>(
    db: &SqlitePool,
    sql: &'static str,
    parent_id: i64,
    urls: impl Iterator<Item = &'a Url>,
) -> Result<HashMap<String, i64>, ApiError> {
    let urls = urls.map(Url::as_str).collect::<Vec<_>>();
    let rows = sqlx::query_as(sql)
        .bind(parent_id)
        .bind(Json(urls))
        .fetch_all(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(rows.into_iter().collect())
}

async fn properties(
    store: &Store,
    user: i64,
    kind: Kind,
    target: DavReadTarget,
) -> Result<DavReadResult, ApiError> {
    let untrusted_properties = match target {
        DavReadTarget::Service { id } => {
            DavReadProperties::Capability(Box::new(probe(store, user, kind, Some(id), None).await?))
        }
        DavReadTarget::Collection { id } => {
            DavReadProperties::Capability(Box::new(probe(store, user, kind, None, Some(id)).await?))
        }
        DavReadTarget::Object { id } => {
            DavReadProperties::Object(object_properties(store, user, kind, id).await?)
        }
    };
    Ok(DavReadResult::Properties {
        target,
        untrusted_properties,
    })
}

async fn object_target(
    store: &Store,
    user: i64,
    kind: Kind,
    id: i64,
) -> Result<(Dav, Url), ApiError> {
    if id < 1 {
        return Err(invalid("Use a positive DAV object ID."));
    }
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let (collection_id, href): (i64, String) =
        sqlx::query_as("SELECT collection_id,url FROM items WHERE id=?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(not_found)?;
    let target = super::configured_on(&mut tx, kind, None, Some(collection_id)).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    let collection = target.collection_url.as_deref().ok_or_else(not_found)?;
    let collection = transport::service_url(collection).map_err(provider_error)?;
    let dav = target.client(store, user, kind)?;
    let url = dav.object_url(&collection, &href).map_err(provider_error)?;
    Ok((dav, url))
}

async fn object_properties(
    store: &Store,
    user: i64,
    kind: Kind,
    id: i64,
) -> Result<DavObjectProperties, ApiError> {
    let (dav, url) = object_target(store, user, kind, id).await?;
    let response = dav
        .read_properties(&url, OBJECT_REQUEST)
        .await
        .map_err(provider_error)?;
    let status = response.status();
    let row = if status == StatusCode::MULTI_STATUS {
        Some(
            dav.capability_row(&url, response)
                .await
                .map_err(provider_error)?,
        )
    } else {
        None
    };
    let parsed = ReportedProperties::from_row(row.as_ref()).map_err(provider_error)?;
    let value = |name| {
        parsed
            .get(DAV, name)
            .map(|node| node.value())
            .transpose()
            .map_err(provider_error)
    };
    let etag = value("getetag")?
        .map(transport::parse_etag)
        .transpose()
        .map_err(provider_error)?;
    let content_length = value("getcontentlength")?
        .map(str::parse)
        .transpose()
        .map_err(provider_error)?;
    Ok(DavObjectProperties {
        kind,
        propfind_status: status.as_u16(),
        resource_status: parsed.resource_status,
        properties: OBJECT_PROPERTIES
            .iter()
            .map(|name| parsed.property_status(DAV, name))
            .collect(),
        display_name: parsed
            .get(DAV, "displayname")
            .map(text)
            .transpose()
            .map_err(provider_error)?,
        etag: etag.map(str::to_owned),
        content_type: parsed
            .get(DAV, "getcontenttype")
            .map(text)
            .transpose()
            .map_err(provider_error)?,
        content_length,
    })
}

async fn export(
    store: &Store,
    user: i64,
    kind: Kind,
    object_id: i64,
) -> Result<DavReadResult, ApiError> {
    let (dav, url) = object_target(store, user, kind, object_id).await?;
    let (etag, raw) = dav
        .fetch_bounded(&RemoteObject { url, etag: None }, MAX_EXPORT)
        .await
        .map_err(provider_error)?;
    content::project(kind, &raw).map_err(provider_error)?;
    Ok(DavReadResult::Export {
        object_id,
        format: match kind {
            Kind::Caldav => DavExportFormat::Icalendar,
            Kind::Carddav => DavExportFormat::Vcard,
        },
        etag,
        untrusted_content: raw,
    })
}
