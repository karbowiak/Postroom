use schemars::JsonSchema;
use std::collections::{BTreeMap, BTreeSet};

use crate::db::accounts;
use anyhow::{Result, ensure};
use axum::http::StatusCode;
use reqwest::{Response, header::HeaderMap};
use serde::Serialize;
use sqlx::{SqliteConnection, SqlitePool};

use super::{
    Kind, invalid, not_found, open_credentials,
    transport::{self, Dav, DiscoveryRoot, Node},
};
use crate::{api::ApiError, storage::Store};

pub(crate) mod access;
pub(crate) mod collection_delete;
pub(crate) mod object_lock;
pub(crate) mod read;
pub(crate) mod write;

const DAV: &str = "DAV:";
const CALENDAR: &str = "urn:ietf:params:xml:ns:caldav";
const CONTACTS: &str = "urn:ietf:params:xml:ns:carddav";
const SERVER: &str = "http://calendarserver.org/ns/";

macro_rules! property_request {
    ($specific:literal) => {
        concat!(
            r#"<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav" xmlns:s="http://calendarserver.org/ns/"><d:prop>"#,
            "<d:displayname/><d:resourcetype/><d:current-user-privilege-set/><d:supported-report-set/><d:sync-token/><d:owner/><s:invite/>",
            $specific,
            "</d:prop></d:propfind>"
        )
    };
}

const CALENDAR_REQUEST: &str = property_request!(
    "<c:supported-calendar-component-set/><c:calendar-timezone/><c:calendar-description/><c:schedule-inbox-URL/><c:schedule-outbox-URL/><c:calendar-user-address-set/>"
);
const CONTACTS_REQUEST: &str = property_request!("<a:supported-address-data/>");
const COMMON_PROPERTIES: &[(&str, &str)] = &[
    (DAV, "displayname"),
    (DAV, "resourcetype"),
    (DAV, "current-user-privilege-set"),
    (DAV, "supported-report-set"),
    (DAV, "sync-token"),
    (DAV, "owner"),
    (SERVER, "invite"),
];
const CALENDAR_PROPERTIES: &[(&str, &str)] = &[
    (CALENDAR, "supported-calendar-component-set"),
    (CALENDAR, "calendar-timezone"),
    (CALENDAR, "calendar-description"),
    (CALENDAR, "schedule-inbox-URL"),
    (CALENDAR, "schedule-outbox-URL"),
    (CALENDAR, "calendar-user-address-set"),
];
const CONTACTS_PROPERTIES: &[(&str, &str)] = &[(CONTACTS, "supported-address-data")];

pub(super) struct ConfiguredTarget {
    service_id: i64,
    service_url: String,
    account: crate::db::accounts::Account,
    nextcloud: bool,
    nextcloud_account_id: Option<i64>,
    nextcloud_site_url: Option<String>,
    collection_id: Option<i64>,
    pub(super) collection_url: Option<String>,
}

impl ConfiguredTarget {
    pub(super) fn client(&self, store: &Store, user: i64, kind: Kind) -> Result<Dav, ApiError> {
        let base = transport::service_url(&self.service_url).map_err(unavailable)?;
        let credentials = open_credentials(store, user, &self.account)
            .map_err(|_| ApiError::internal("could not open the saved DAV credentials"))?;
        Ok(Dav::new(base, kind, credentials))
    }
}

/// The provider type of a DAV service: `generic` for a standalone CalDAV or CardDAV service,
/// or `nextcloud` for a service of a Nextcloud account.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavCapabilityProvider")]
#[serde(rename_all = "lowercase")]
enum Provider {
    Generic,
    Nextcloud,
}

/// The resource that the server probed: `collection` for one calendar or address book,
/// or `home` for the calendar or address book home of the service.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum DavCapabilityTarget {
    Collection,
    Home,
}

/// A namespaced WebDAV XML name.
#[derive(Clone, Ord, PartialOrd, PartialEq, Eq, Serialize, JsonSchema)]
struct DavPropertyName {
    /// XML namespace URI, such as `DAV:`.
    namespace: String,
    /// Local element name.
    name: String,
}

impl DavPropertyName {
    fn new(namespace: &str, name: &str) -> Self {
        Self {
            namespace: namespace.into(),
            name: name.into(),
        }
    }

    fn from_node(node: &Node) -> Result<Self> {
        ensure!(
            node.name.len() <= 256 && node.namespace.len() <= 512,
            "invalid DAV capability name"
        );
        Ok(Self::new(&node.namespace, &node.name))
    }
}

/// How the provider answered for one requested property.
///
/// - `reported`: the provider returned the property.
/// - `missing`: the provider reported the property as absent.
/// - `denied`: the provider refused access to the property.
/// - `unknown`: the provider did not report a usable status.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum DavPropertyState {
    Reported,
    Missing,
    Denied,
    Unknown,
}

/// The provider answer for one requested property.
#[derive(Serialize, JsonSchema)]
struct DavPropertyStatus {
    /// Requested property.
    property: DavPropertyName,
    /// Interpreted answer.
    state: DavPropertyState,
    /// The explicit per-property HTTP status, when the provider supplied one.
    status: Option<u16>,
}

/// What the provider reported for the probed resource.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct DavProviderCapabilities {
    /// The status of the OPTIONS request, independently of PROPFIND.
    options_status: u16,
    /// Allowed methods from Allow. Null means the provider omitted the header.
    methods: Option<Vec<String>>,
    /// Compliance classes from DAV. Null means the provider omitted the header.
    extensions: Option<Vec<String>>,
    /// HTTP status of the PROPFIND request.
    propfind_status: u16,
    /// A resource-level status inside a multistatus response, when present.
    resource_status: Option<u16>,
    /// Answer for each requested property.
    properties: Vec<DavPropertyStatus>,
    /// Display name, when reported.
    display_name: Option<String>,
    /// Resource types, when reported.
    resource_types: Option<Vec<DavPropertyName>>,
    /// Privileges of the signed-in provider user, when reported.
    privileges: Option<Vec<DavPropertyName>>,
    /// Supported reports, when reported.
    reports: Option<Vec<DavPropertyName>>,
    /// Whether the resource has a sync token, when reported.
    has_sync_token: Option<bool>,
    /// Whether the resource names an owner, when reported.
    has_owner: Option<bool>,
    /// Whether the provider returned its sharing invitation property.
    reports_sharing_invites: bool,
    /// Calendar or address book properties.
    kind_specific: DavKindCapabilities,
}

/// Properties that only calendars or only address books have.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "kind", content = "capabilities", rename_all = "lowercase")]
enum DavKindCapabilities {
    /// CalDAV properties.
    Calendar(DavCalendarCapabilities),
    /// CardDAV properties.
    Contacts(DavContactsCapabilities),
}

/// CalDAV properties of the probed resource. Null means the provider did not report the property.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct DavCalendarCapabilities {
    /// Supported component names, such as `VEVENT` and `VTODO`.
    components: Option<Vec<String>>,
    /// Whether the calendar has a default time zone.
    has_timezone: Option<bool>,
    /// Calendar description of up to 512 characters.
    description: Option<String>,
    /// Whether the provider names a scheduling inbox.
    has_schedule_inbox: Option<bool>,
    /// Whether the provider names a scheduling outbox.
    has_schedule_outbox: Option<bool>,
    /// Whether the provider lists calendar user addresses.
    has_user_addresses: Option<bool>,
}

/// CardDAV properties of the probed resource.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct DavContactsCapabilities {
    /// Supported vCard formats. Null means the provider did not report them.
    address_data: Option<Vec<DavAddressData>>,
}

/// One vCard format that an address book accepts.
#[derive(Serialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
struct DavAddressData {
    /// Media type, such as `text/vcard`.
    content_type: Option<String>,
    /// vCard version, such as `3.0`.
    version: Option<String>,
}

/// A DAV operation that Postroom supports for this service. Operations with `reviewed` in the
/// name need a reviewed ETag or review token. The `nextcloud` provider adds the access,
/// collection delete and calendar trash operations.
#[derive(Clone, Copy, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum PostroomDavOperation {
    ReadCachedObjects,
    SyncCollections,
    CreateCollections,
    UpdateCollectionMetadata,
    ReadCollectionAccess,
    ManageReviewedCollectionShares,
    ManageReviewedCalendarPublication,
    DeleteReviewedCollections,
    CreateObjects,
    UpdateReviewedObjects,
    DeleteReviewedObjects,
    ManageReviewedObjectLocks,
    QueryProviderFreeBusy,
    ListCalendarTrash,
    RestoreReviewedCalendarTrash,
    ChangeContactGroups,
    PreviewContactMerge,
    ApplyReviewedContactMerge,
}

/// The capabilities of a DAV service or collection, from a live provider probe.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavCapabilities {
    /// Protocol of the service.
    kind: Kind,
    /// Local ID of the DAV service.
    service_id: i64,
    /// Local collection ID, when the probe targeted one collection.
    collection_id: Option<i64>,
    /// Whether the probe read one collection or the service home.
    target: DavCapabilityTarget,
    /// Provider type from the Postroom service configuration.
    provider: Provider,
    /// What the provider reported.
    detected: DavProviderCapabilities,
    /// Installed operations. OAuth scopes and provider privileges still apply.
    postroom_operations: Vec<PostroomDavOperation>,
}

pub(super) async fn configured(
    db: &SqlitePool,
    kind: Kind,
    service: Option<i64>,
    collection: Option<i64>,
) -> Result<ConfiguredTarget, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let target = configured_on(&mut tx, kind, service, collection).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(target)
}

async fn configured_on(
    conn: &mut SqliteConnection,
    kind: Kind,
    service: Option<i64>,
    collection: Option<i64>,
) -> Result<ConfiguredTarget, ApiError> {
    if service.is_some_and(|id| id <= 0) || collection.is_some_and(|id| id <= 0) {
        return Err(invalid("Use positive service and collection IDs."));
    }
    let (id, collection_url) = if let Some(collection_id) = collection {
        let (account, url): (i64, String) =
            sqlx::query_as("SELECT account_id,url FROM collections WHERE id=? AND kind=?")
                .bind(collection_id)
                .bind(kind.collection_kind())
                .fetch_optional(&mut *conn)
                .await
                .map_err(ApiError::internal)?
                .ok_or_else(not_found)?;
        if service.is_some_and(|id| id != account) {
            return Err(not_found());
        }
        (Some(account), Some(url))
    } else {
        (service, None)
    };
    let account = if let Some(id) = id {
        super::account(conn, id, kind).await?
    } else {
        let mut candidates = accounts::list_kind(conn, kind.into())
            .await
            .map_err(ApiError::internal)?
            .into_iter();
        let account = candidates.next().ok_or_else(not_found)?;
        if candidates.next().is_some() {
            return Err(ApiError::conflict(
                "Choose a DAV service or collection explicitly.",
            ));
        }
        account
    };
    let parent = match account.parent_id {
        Some(id) => accounts::get(conn, id)
            .await
            .map_err(ApiError::internal)?
            .filter(|a| a.kind == accounts::Kind::Nextcloud),
        None => None,
    };
    Ok(ConfiguredTarget {
        service_id: account.id,
        service_url: super::account_url(&account)?.to_owned(),
        nextcloud: parent.is_some(),
        nextcloud_account_id: parent.as_ref().map(|a| a.id),
        nextcloud_site_url: parent.and_then(|a| a.url),
        collection_id: collection,
        collection_url,
        account,
    })
}

fn unavailable(_: anyhow::Error) -> ApiError {
    ApiError(
        StatusCode::BAD_GATEWAY,
        "The DAV provider capabilities could not be verified.".into(),
    )
}

pub(crate) async fn probe(
    store: &Store,
    user: i64,
    kind: Kind,
    service: Option<i64>,
    collection: Option<i64>,
) -> Result<DavCapabilities, ApiError> {
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let service = configured(&mailbox.db, kind, service, collection).await?;
    let dav = service.client(store, user, kind)?;
    let (url, target) = match service.collection_url {
        Some(url) => (
            transport::service_url(&url).map_err(unavailable)?,
            DavCapabilityTarget::Collection,
        ),
        None => match dav.discover_root().await.map_err(unavailable)? {
            DiscoveryRoot::Collection(collection) => {
                (collection.url, DavCapabilityTarget::Collection)
            }
            DiscoveryRoot::Homes(mut homes) if homes.len() == 1 => {
                (homes.remove(0), DavCapabilityTarget::Home)
            }
            DiscoveryRoot::Homes(_) => {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "This service advertises several homes. Choose a discovered collection.".into(),
                ));
            }
        },
    };
    let body = match kind {
        Kind::Caldav => CALENDAR_REQUEST,
        Kind::Carddav => CONTACTS_REQUEST,
    };
    let (options, properties) = dav
        .probe_capabilities(&url, body)
        .await
        .map_err(unavailable)?;
    let property_status = properties.status().as_u16();
    let row = if properties.status() == StatusCode::MULTI_STATUS {
        Some(
            dav.capability_row(&url, properties)
                .await
                .map_err(unavailable)?,
        )
    } else {
        None
    };
    let detected = describe(kind, &options, property_status, row.as_ref()).map_err(unavailable)?;
    let mut postroom_operations = vec![
        PostroomDavOperation::ReadCachedObjects,
        PostroomDavOperation::SyncCollections,
        PostroomDavOperation::CreateCollections,
        PostroomDavOperation::UpdateCollectionMetadata,
        PostroomDavOperation::CreateObjects,
        PostroomDavOperation::UpdateReviewedObjects,
        PostroomDavOperation::DeleteReviewedObjects,
        PostroomDavOperation::ManageReviewedObjectLocks,
    ];
    if service.nextcloud {
        postroom_operations.extend([
            PostroomDavOperation::ReadCollectionAccess,
            PostroomDavOperation::ManageReviewedCollectionShares,
            PostroomDavOperation::DeleteReviewedCollections,
        ]);
        if kind == Kind::Caldav {
            postroom_operations.push(PostroomDavOperation::ManageReviewedCalendarPublication);
        }
    }
    if kind == Kind::Caldav {
        postroom_operations.push(PostroomDavOperation::QueryProviderFreeBusy);
        if service.nextcloud {
            postroom_operations.extend([
                PostroomDavOperation::ListCalendarTrash,
                PostroomDavOperation::RestoreReviewedCalendarTrash,
            ]);
        }
    } else {
        postroom_operations.extend([
            PostroomDavOperation::ChangeContactGroups,
            PostroomDavOperation::PreviewContactMerge,
            PostroomDavOperation::ApplyReviewedContactMerge,
        ]);
    }
    Ok(DavCapabilities {
        kind,
        service_id: service.service_id,
        collection_id: service.collection_id,
        target,
        provider: if service.nextcloud {
            Provider::Nextcloud
        } else {
            Provider::Generic
        },
        detected,
        postroom_operations,
    })
}

fn tokens(headers: &HeaderMap, name: &'static str) -> Result<Option<Vec<String>>> {
    if !headers.contains_key(name) {
        return Ok(None);
    }
    let mut values = BTreeSet::new();
    for header in headers.get_all(name) {
        let value = header.to_str()?;
        let mut uri = false;
        for token in value
            .split(|ch| match ch {
                '<' if name == "dav" => {
                    uri = true;
                    false
                }
                '>' if name == "dav" => {
                    uri = false;
                    false
                }
                ',' => !uri,
                _ => false,
            })
            .map(str::trim)
            .filter(|token| !token.is_empty())
        {
            ensure!(
                token.len() <= 512 && values.len() < 256,
                "DAV response contains too many capability tokens"
            );
            if name == "allow" {
                reqwest::Method::from_bytes(token.as_bytes())?;
            }
            values.insert(token.to_owned());
        }
    }
    Ok(Some(values.into_iter().collect()))
}

struct ReportedProperties<'a> {
    resource_status: Option<u16>,
    values: BTreeMap<(&'a str, &'a str), (u16, &'a Node)>,
}

impl<'a> ReportedProperties<'a> {
    fn from_row(row: Option<&'a Node>) -> Result<Self> {
        let mut parsed = Self {
            resource_status: None,
            values: BTreeMap::new(),
        };
        let Some(row) = row else { return Ok(parsed) };
        ensure!(row.text.trim().is_empty(), "unexpected DAV resource text");
        if row.child(DAV, "status").is_some() {
            parsed.resource_status = Some(transport::status(row.required(DAV, "status")?)?);
        }
        for group in row.children.iter().filter(|node| node.is(DAV, "propstat")) {
            let code = transport::status(group.required(DAV, "status")?)?;
            ensure!((100..=599).contains(&code), "invalid DAV property status");
            let props = group.required(DAV, "prop")?;
            ensure!(props.text.trim().is_empty(), "invalid DAV property group");
            for value in &props.children {
                ensure!(
                    parsed
                        .values
                        .insert((&value.namespace, &value.name), (code, value))
                        .is_none(),
                    "DAV capabilities repeated a property"
                );
            }
        }
        ensure!(
            parsed
                .resource_status
                .is_none_or(|status| (100..=599).contains(&status)),
            "invalid DAV resource status"
        );
        Ok(parsed)
    }

    fn get(&self, namespace: &str, name: &str) -> Option<&'a Node> {
        if self.resource_status.is_some_and(|status| status != 200) {
            return None;
        }
        self.values
            .get(&(namespace, name))
            .and_then(|&(status, node)| (status == 200).then_some(node))
    }

    fn property_status(&self, namespace: &str, name: &str) -> DavPropertyStatus {
        let status = self.values.get(&(namespace, name)).map(|&(code, _)| code);
        let state = match status {
            Some(200) if self.resource_status.is_none_or(|status| status == 200) => {
                DavPropertyState::Reported
            }
            Some(404 | 410) => DavPropertyState::Missing,
            Some(401 | 403) => DavPropertyState::Denied,
            _ => DavPropertyState::Unknown,
        };
        DavPropertyStatus {
            property: DavPropertyName::new(namespace, name),
            state,
            status,
        }
    }
}

fn text(node: &Node) -> Result<String> {
    Ok(node.value()?.chars().take(512).collect())
}

fn href_present(node: &Node) -> bool {
    node.children
        .iter()
        .any(|child| child.is(DAV, "href") && child.value().is_ok_and(|value| !value.is_empty()))
}

fn names<'a>(nodes: impl Iterator<Item = &'a Node>) -> Result<Vec<DavPropertyName>> {
    let mut names = BTreeSet::new();
    for node in nodes {
        ensure!(names.len() < 256, "DAV property reported too many names");
        names.insert(DavPropertyName::from_node(node)?);
    }
    Ok(names.into_iter().collect())
}

fn wrapped_names(node: &Node, entry: &str, wrapper: Option<&str>) -> Result<Vec<DavPropertyName>> {
    names(
        node.children
            .iter()
            .filter(|child| child.is(DAV, entry))
            .filter_map(|child| match wrapper {
                Some(name) => child.child(DAV, name),
                None => Some(child),
            })
            .flat_map(|child| &child.children),
    )
}

fn calendar_components(node: &Node) -> Result<Vec<String>> {
    let mut components = BTreeSet::new();
    for item in node
        .children
        .iter()
        .filter(|child| child.is(CALENDAR, "comp"))
    {
        let name = item
            .attribute("name")
            .filter(|name| !name.is_empty())
            .ok_or_else(|| anyhow::anyhow!("DAV calendar component omitted its name"))?;
        ensure!(
            components.len() < 256,
            "DAV provider reported too many components"
        );
        components.insert(name.to_owned());
    }
    Ok(components.into_iter().collect())
}

fn address_data(node: &Node) -> Result<Vec<DavAddressData>> {
    let mut formats = BTreeSet::new();
    for item in node
        .children
        .iter()
        .filter(|child| child.is(CONTACTS, "address-data-type"))
    {
        ensure!(
            formats.len() < 256,
            "DAV provider reported too many address formats"
        );
        formats.insert(DavAddressData {
            content_type: item.attribute("content-type").map(str::to_owned),
            version: item.attribute("version").map(str::to_owned),
        });
    }
    Ok(formats.into_iter().collect())
}

fn describe(
    kind: Kind,
    options: &Response,
    propfind_status: u16,
    row: Option<&Node>,
) -> Result<DavProviderCapabilities> {
    let properties = ReportedProperties::from_row(row)?;
    let dav = |name| properties.get(DAV, name);
    let (specific, kind_specific) = match kind {
        Kind::Caldav => {
            let calendar = |name| properties.get(CALENDAR, name);
            (
                CALENDAR_PROPERTIES,
                DavKindCapabilities::Calendar(DavCalendarCapabilities {
                    components: calendar("supported-calendar-component-set")
                        .map(calendar_components)
                        .transpose()?,
                    has_timezone: calendar("calendar-timezone")
                        .map(|node| !node.text.trim().is_empty()),
                    description: calendar("calendar-description").map(text).transpose()?,
                    has_schedule_inbox: calendar("schedule-inbox-URL").map(href_present),
                    has_schedule_outbox: calendar("schedule-outbox-URL").map(href_present),
                    has_user_addresses: calendar("calendar-user-address-set").map(href_present),
                }),
            )
        }
        Kind::Carddav => (
            CONTACTS_PROPERTIES,
            DavKindCapabilities::Contacts(DavContactsCapabilities {
                address_data: properties
                    .get(CONTACTS, "supported-address-data")
                    .map(address_data)
                    .transpose()?,
            }),
        ),
    };
    Ok(DavProviderCapabilities {
        options_status: options.status().as_u16(),
        methods: tokens(options.headers(), "allow")?,
        extensions: tokens(options.headers(), "dav")?,
        propfind_status,
        resource_status: properties.resource_status,
        properties: COMMON_PROPERTIES
            .iter()
            .chain(specific)
            .map(|&(namespace, name)| properties.property_status(namespace, name))
            .collect(),
        display_name: dav("displayname").map(text).transpose()?,
        resource_types: dav("resourcetype")
            .map(|node| names(node.children.iter()))
            .transpose()?,
        privileges: dav("current-user-privilege-set")
            .map(|node| wrapped_names(node, "privilege", None))
            .transpose()?,
        reports: dav("supported-report-set")
            .map(|node| wrapped_names(node, "supported-report", Some("report")))
            .transpose()?,
        has_sync_token: dav("sync-token").map(|node| !node.text.trim().is_empty()),
        has_owner: dav("owner").map(href_present),
        reports_sharing_invites: properties.get(SERVER, "invite").is_some(),
        kind_specific,
    })
}
