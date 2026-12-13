use aide::axum::{ApiRouter, routing};
use anyhow::{Result, bail};
use axum::{
    Json,
    extract::{DefaultBodyLimit, Path, Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, StatusCode},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Sqlite, SqliteConnection, SqlitePool};

use crate::{
    api::{Actor, ApiError, Server},
    db::accounts,
    outbound,
};

pub(crate) mod alarms;
pub(crate) mod alerts;
pub(crate) mod calendar;
pub(crate) mod calendar_read;
pub(crate) mod capabilities;
pub(crate) mod contacts;
pub(crate) mod content;
pub(crate) mod free_busy;
mod nextcloud;
mod places;
pub(crate) mod preferences;
mod sync;
mod timezone;
mod transport;
mod write;

#[cfg(test)]
mod tests;

pub(crate) use nextcloud::{nextcloud_urls, trash as calendar_trash};
pub(crate) use sync::enqueue_after_edit;
pub use sync::{enqueue_configured, enqueue_due, register_workers};
pub(crate) use transport::ObjectHttpStatus;
pub(crate) use write::{object_put, transfer};

/// The DAV protocol of a service: `caldav` for calendars or `carddav` for address books.
#[derive(Clone, Copy, PartialEq, Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavKind")]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Caldav,
    Carddav,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Caldav => "caldav",
            Self::Carddav => "carddav",
        }
    }

    fn collection_kind(self) -> &'static str {
        match self {
            Self::Caldav => "calendar",
            Self::Carddav => "address_book",
        }
    }

    fn well_known(self) -> &'static str {
        match self {
            Self::Caldav => "/.well-known/caldav",
            Self::Carddav => "/.well-known/carddav",
        }
    }

    fn resource_type(self) -> (&'static str, &'static str) {
        match self {
            Self::Caldav => ("urn:ietf:params:xml:ns:caldav", "calendar"),
            Self::Carddav => ("urn:ietf:params:xml:ns:carddav", "addressbook"),
        }
    }

    fn home_property(self) -> (&'static str, &'static str) {
        match self {
            Self::Caldav => ("urn:ietf:params:xml:ns:caldav", "calendar-home-set"),
            Self::Carddav => ("urn:ietf:params:xml:ns:carddav", "addressbook-home-set"),
        }
    }

    fn collection_name(self) -> &'static str {
        match self {
            Self::Caldav => "Calendar",
            Self::Carddav => "Address book",
        }
    }
}

impl TryFrom<accounts::Kind> for Kind {
    type Error = anyhow::Error;
    fn try_from(value: accounts::Kind) -> Result<Self> {
        match value {
            accounts::Kind::Caldav => Ok(Self::Caldav),
            accounts::Kind::Carddav => Ok(Self::Carddav),
            _ => bail!("expected a DAV account"),
        }
    }
}

impl From<Kind> for accounts::Kind {
    fn from(value: Kind) -> Self {
        match value {
            Kind::Caldav => Self::Caldav,
            Kind::Carddav => Self::Carddav,
        }
    }
}

/// The local resource in the path.
#[derive(Deserialize, JsonSchema)]
struct Resource<T> {
    /// Local ID of the resource. `GET /api/events/{id}` also accepts an occurrence ID from a range result.
    id: T,
}

fn id_parameter(
    op: aide::transform::TransformOperation<'_>,
) -> aide::transform::TransformOperation<'_> {
    op.input::<Path<Resource<i64>>>()
}

fn reviewed_write(
    op: aide::transform::TransformOperation<'_>,
) -> aide::transform::TransformOperation<'_> {
    use crate::api::Problem;
    request_header(
        id_parameter(op),
        "If-Match",
        "A single strong ETag for the reviewed object.",
    )
    .response::<412, Json<Problem>>()
    .response::<422, Json<Problem>>()
    .response::<502, Json<Problem>>()
}

fn request_header<'a>(
    mut op: aide::transform::TransformOperation<'a>,
    name: &str,
    description: &str,
) -> aide::transform::TransformOperation<'a> {
    use aide::openapi::{
        Parameter, ParameterData, ParameterSchemaOrContent, ReferenceOr, SchemaObject,
    };
    op.inner_mut()
        .parameters
        .push(ReferenceOr::Item(Parameter::Header {
            style: Default::default(),
            parameter_data: ParameterData {
                name: name.to_owned(),
                description: Some(description.to_owned()),
                required: false,
                deprecated: None,
                format: ParameterSchemaOrContent::Schema(SchemaObject {
                    json_schema: schemars::json_schema!({"type":"string"}),
                    example: None,
                    external_docs: None,
                }),
                example: None,
                examples: Default::default(),
                explode: None,
                extensions: Default::default(),
            },
        }));
    op
}

fn response_header<T: JsonSchema>(
    description: &str,
) -> aide::openapi::ReferenceOr<aide::openapi::Header> {
    use aide::openapi::{Header, ParameterSchemaOrContent, ReferenceOr, SchemaObject};
    ReferenceOr::Item(Header {
        description: Some(description.to_owned()),
        required: false,
        deprecated: None,
        style: Default::default(),
        format: ParameterSchemaOrContent::Schema(SchemaObject {
            json_schema: schemars::schema_for!(T),
            example: None,
            external_docs: None,
        }),
        example: None,
        examples: Default::default(),
        extensions: Default::default(),
    })
}

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/accounts/{id}/dav-sync-runs",
            routing::get_with(service_runs, |op| {
                id_parameter(op)
                    .summary("List recent refresh jobs of a DAV service.")
                    .description(
                        "Returns up to 50 recent refresh jobs of the CalDAV or CardDAV service, newest first. \
                         Returns 404 when the signed-in user has no CalDAV or CardDAV service with this ID.",
                    )
            })
            .post_with(sync_service, |op| {
                id_parameter(op)
                    .summary("Queue a refresh of a DAV service.")
                    .description(
                        "Queues collection discovery and a read-only refresh of the CalDAV or CardDAV service. \
                         A request that is still pending shares its job with this request. \
                         Returns 202 with the job ID, or 404 for an unknown service.",
                    )
                    .response::<202, Json<Accepted>>()
            }),
        )
        .api_route(
            "/api/calendars",
            routing::get_with(list_calendars, |op| {
                op.summary("List the calendars.").description(
                    "Returns the calendars that the CalDAV services of the signed-in user discovered, sorted by name. \
                     CalDAV is the protocol for calendars. \
                     The field `isDefault` marks the selected default calendar for new events.",
                )
            }),
        )
        .api_route(
            "/api/address-books",
            routing::get_with(list_address_books, |op| {
                op.summary("List the address books.").description(
                    "Returns the address books that the CardDAV services of the signed-in user discovered, sorted by name. \
                     CardDAV is the protocol for address books. \
                     The field `isDefault` marks the selected default address book for new contacts.",
                )
            }),
        )
        .api_route(
            "/api/calendars/{id}/events",
            routing::get_with(list_collection_events, |op| {
                op.summary("List or expand the events of one calendar.")
                    .description(
                        "Works like `GET /api/events` with `collectionId` set to this calendar. \
                         Returns 400 when `collectionId` names a different calendar, and 404 for an unknown calendar.",
                    )
            }),
        )
        .api_route(
            "/api/events",
            routing::get_with(list_calendar_objects, |op| {
                op.summary("List calendar objects or expand events in a range.")
                    .description(
                        "Without `start` and `end`, returns the cached calendar objects in local ID order. \
                         With both bounds, returns a page of event occurrences that expands recurring events and skips cancelled ones. \
                         A range can span at most 366 days and does not accept `afterId`. \
                         Returns 400 for an invalid query.",
                    )
            }),
        )
        .api_route(
            "/api/events/{id}",
            routing::get_with(get_calendar_object, |op| {
                op.summary("Read a calendar object or one occurrence.")
                    .description(
                        "A numeric ID returns the cached calendar object with its original iCalendar text. \
                         An occurrence ID from a range result returns that occurrence. \
                         Returns 400 for an invalid ID and 404 when the object or occurrence does not exist.",
                    )
                    .input::<Path<Resource<String>>>()
            }),
        )
        .api_route(
            "/api/contacts",
            routing::get_with(list_contacts, |op| {
                op.summary("List and search the cached contacts.")
                    .description(
                        "Returns cached contacts in local ID order, with the photo state and a note preview. \
                         The header `X-Next-After-Id` is present when more contacts match. \
                         Returns 400 for an invalid query.",
                    )
                    .response_with::<200, Json<Vec<contacts::ListEntry>>, _>(|mut response| {
                    response.inner().headers.insert(
                        "X-Next-After-Id".into(),
                        response_header::<i64>(
                            "Present only when another contact matches. Pass this ID as afterId to fetch the next page.",
                        ),
                    );
                    response
                })
            }),
        )
        .api_route(
            "/api/contacts/{id}",
            routing::get_with(get_contact, |op| {
                id_parameter(op)
                    .summary("Read a cached contact.")
                    .description(
                        "Returns the cached contact with its original vCard and its editable fields. \
                         Returns 404 for an unknown contact.",
                    )
            }),
        )
        .merge(calendar::routes())
        .merge(contacts::routes())
        .merge(places::routes())
        .merge(preferences::routes())
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
}

/// Unseal a DAV service's stored login. Errors never include the plaintext.
fn open_credentials(
    store: &crate::storage::Store,
    user: i64,
    account: &crate::db::accounts::Account,
) -> Result<transport::Credentials> {
    let plain = crate::db::accounts::open_secret(store, user, account)?;
    serde_json::from_slice(&plain).map_err(|_| anyhow::anyhow!("invalid stored DAV credentials"))
}

/// Read the typed account inside the same transaction as its DAV cache.
async fn account(
    conn: &mut SqliteConnection,
    id: i64,
    kind: Kind,
) -> Result<accounts::Account, ApiError> {
    accounts::get(conn, id)
        .await
        .map_err(ApiError::internal)?
        .filter(|row| row.kind == kind.into())
        .ok_or_else(not_found)
}

fn account_url(account: &accounts::Account) -> Result<&str, ApiError> {
    account
        .url
        .as_deref()
        .ok_or_else(|| ApiError::internal("DAV account has no URL"))
}

fn not_found() -> ApiError {
    ApiError::not_found("DAV resource not found.")
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::bad(message)
}

use crate::api::Body;

pub(crate) async fn enqueue_service(state: &Server, user: i64, id: i64) -> Result<i64> {
    Ok(sync::enqueue(&state.store, &state.queue, user, id)
        .await?
        .id())
}

async fn provider_url(raw: &str, username: &str, password: &str) -> Result<url::Url, ApiError> {
    validate_provider_login(username, password)?;
    let url = transport::service_url(raw).map_err(|error| invalid(error.to_string()))?;
    check_provider_url(&url).await?;
    Ok(url)
}

fn validate_provider_login(username: &str, password: &str) -> Result<(), ApiError> {
    if username.is_empty()
        || username.len() > 512
        || username.contains(':')
        || username.chars().any(char::is_control)
        || password.is_empty()
        || password.len() > 4096
        || password.chars().any(char::is_control)
    {
        return Err(invalid(
            "Use a DAV username and password without control characters or a colon in the username.",
        ));
    }
    Ok(())
}

async fn check_provider_url(url: &url::Url) -> Result<(), ApiError> {
    outbound::http_client(url)
        .await
        .map(|_| ())
        .map_err(|_| invalid("The DAV URL is rejected by the outbound provider policy."))
}

/// A collection that the provider advertised during discovery.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavDiscoveredCollection")]
pub(crate) struct Discovered {
    /// Display name from the provider.
    pub(crate) name: String,
    /// Display color from the provider, when set.
    pub(crate) color: Option<String>,
    /// Whether the provider advertises any write privilege.
    pub(crate) writable: bool,
}

/// The result of a DAV login and discovery check.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavTestResult")]
pub(crate) struct TestResult {
    /// Protocol that the check used.
    pub(crate) kind: Kind,
    /// Collections that the provider advertised.
    pub(crate) collections: Vec<Discovered>,
}

/// Validate the login and endpoint, then list the collections advertised by the provider.
pub(crate) async fn discover(
    kind: Kind,
    endpoint: &str,
    username: &str,
    password: &str,
) -> Result<TestResult, ApiError> {
    let url = provider_url(endpoint, username, password).await?;
    let dav = transport::Dav::new(
        url,
        kind,
        transport::Credentials {
            username: username.to_owned(),
            password: password.to_owned(),
        },
    );
    let collections = tokio::time::timeout(std::time::Duration::from_secs(20), dav.discover())
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| {
            ApiError(
                StatusCode::BAD_GATEWAY,
                "The DAV provider discovery did not complete.".into(),
            )
        })?;
    let collections = collections
        .into_iter()
        .map(|collection| Discovered {
            name: collection.name,
            color: collection.color,
            writable: collection.writable,
        })
        .collect();
    Ok(TestResult { kind, collections })
}

/// The queued DAV refresh.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavSyncAccepted")]
struct Accepted {
    /// ID of the queued job, or of the pending job that this request joined.
    job_id: i64,
}

/// Request discovery and a read-only refresh. Pending requests share a job.
async fn sync_service(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
) -> Result<(StatusCode, Json<Accepted>), ApiError> {
    require_service(&state, user, id).await?;
    let job_id = enqueue_service(&state, user, id)
        .await
        .map_err(ApiError::internal)?;
    Ok((StatusCode::ACCEPTED, Json(Accepted { job_id })))
}

async fn require_service(state: &Server, user: i64, id: i64) -> Result<(), ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    accounts::get(&mut conn, id)
        .await
        .map_err(ApiError::internal)?
        .filter(|a| matches!(a.kind, accounts::Kind::Caldav | accounts::Kind::Carddav))
        .map(|_| ())
        .ok_or_else(not_found)
}

pub(crate) async fn enqueue_kind(
    server: &Server,
    user: i64,
    kind: Kind,
) -> Result<Vec<i64>, ApiError> {
    sync::enqueue_services(&server.store, &server.queue, user, Some(kind))
        .await
        .map_err(ApiError::internal)
}

/// One refresh job of a DAV service.
#[derive(FromRow, Serialize, JsonSchema)]
#[schemars(rename = "DavSyncRun")]
struct SyncRun {
    /// Queue job ID.
    job_id: i64,
    /// Queue job state, such as `available`, `running`, `retryable` or `completed`.
    state: String,
    /// Number of attempts so far.
    attempt: i64,
    /// Number of attempts before the queue stops retrying.
    max_attempts: i64,
}

/// List up to 50 recent refresh jobs for this DAV service.
async fn service_runs(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
) -> Result<Json<Vec<SyncRun>>, ApiError> {
    require_service(&state, user, id).await?;
    let runs = sqlx::query_as(
        "SELECT j.id AS job_id,j.state,j.attempt,j.max_attempts FROM job_runs r
         JOIN river_job j ON j.id=r.job_id WHERE r.user_id=? AND j.kind='sync_dav'
         AND r.account_id=? ORDER BY j.id DESC LIMIT 50",
    )
    .bind(user)
    .bind(id)
    .fetch_all(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(runs))
}

/// A calendar or address book discovered on the owner's DAV account.
#[derive(FromRow, Serialize, JsonSchema)]
#[schemars(rename = "DavCollection")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Collection {
    /// Local collection ID.
    pub(crate) id: i64,
    /// Local CalDAV or CardDAV account ID.
    #[serde(rename = "accountId")]
    pub(crate) service_id: i64,
    /// Display name of the account that owns this collection.
    account_label: String,
    /// Parent Nextcloud account ID for linked services.
    nextcloud_account_id: Option<i64>,
    /// Display name of the parent Nextcloud account, when linked.
    nextcloud_account_label: Option<String>,
    /// Display name from the provider.
    pub(crate) name: String,
    /// Display color from the provider, when set.
    pub(crate) color: Option<String>,
    /// Whether the provider advertises any write privileges for this collection.
    pub(crate) writable: bool,
    /// Most recent successful refresh, in Unix seconds.
    pub(crate) last_synced_at: Option<i64>,
    /// Safe explanation of the most recent failed refresh.
    pub(crate) last_error: Option<String>,
    /// Whether this collection is the user's selected writable default for its kind.
    is_default: bool,
}

async fn collections(
    state: Server,
    user: i64,
    kind: Kind,
) -> Result<Json<Vec<Collection>>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let preferred_id = preferences::preferred_in(&mut tx, kind).await?;
    let items = collection_records(&mut tx, kind, preferred_id).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(items))
}

async fn collection_records(
    conn: &mut SqliteConnection,
    kind: Kind,
    preferred_id: Option<i64>,
) -> Result<Vec<Collection>, ApiError> {
    sqlx::query_as(
        "SELECT c.id,c.account_id AS service_id,s.label AS account_label,a.id AS nextcloud_account_id,
                a.label AS nextcloud_account_label,c.name,c.color,c.writable,
                c.last_synced_at,c.last_error,COALESCE(c.id=?,0) AS is_default
         FROM collections c JOIN accounts s ON s.id=c.account_id
         LEFT JOIN accounts a ON a.id=s.parent_id AND a.type='nextcloud'
         WHERE c.kind=? ORDER BY c.name COLLATE NOCASE,c.id",
    )
    .bind(preferred_id)
    .bind(kind.collection_kind())
    .fetch_all(conn)
    .await
    .map_err(ApiError::internal)
}

pub(crate) async fn list_calendars(
    Actor(user): Actor,
    State(state): State<Server>,
) -> Result<Json<Vec<Collection>>, ApiError> {
    collections(state, user, Kind::Caldav).await
}

pub(crate) async fn list_address_books(
    Actor(user): Actor,
    State(state): State<Server>,
) -> Result<Json<Vec<Collection>>, ApiError> {
    collections(state, user, Kind::Carddav).await
}

/// Filters and paging for cached calendar objects and contacts.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ObjectQuery {
    /// Case-insensitive literal search text. A list searches the indexed text, and a calendar range searches the title, description and location.
    pub(crate) query: Option<String>,
    /// Calendar or address book ID to limit the results to.
    pub(crate) collection_id: Option<i64>,
    /// Return only objects with a higher local ID. A calendar range does not accept it.
    pub(crate) after_id: Option<i64>,
    /// Page size, from 1 through 200 for calendar objects or 500 for contacts. Defaults to 50, or 100 for a calendar range.
    pub(crate) limit: Option<i64>,
    /// Number of results to skip. Defaults to 0. Calendar ranges use this in place of `afterId`.
    pub(crate) offset: Option<i64>,
    /// Inclusive lower bound of a calendar occurrence range, in RFC 3339. Send it with `end`.
    pub(crate) start: Option<String>,
    /// Exclusive upper bound of a calendar occurrence range, in RFC 3339. Send it with `start`.
    pub(crate) end: Option<String>,
}

/// A cached calendar object or contact.
#[derive(FromRow, Serialize, JsonSchema)]
#[schemars(rename = "DavObject")]
pub(crate) struct DavObject {
    /// Local object ID.
    id: i64,
    /// Local ID of the calendar or address book.
    collection_id: i64,
    /// Display name of the calendar or address book.
    collection_name: String,
    /// Provider ETag of the cached version. Send it in `If-Match` when you change the object.
    etag: Option<String>,
    /// Fields that the server extracted from the object.
    #[sqlx(json)]
    summary: content::Summary,
}

/// A cached calendar object or contact with its original document.
#[derive(FromRow, Serialize, JsonSchema)]
#[schemars(rename = "DavObjectDetail")]
pub(crate) struct ObjectDetail {
    #[sqlx(flatten)]
    #[serde(flatten)]
    object: DavObject,
    /// Original UTF-8 iCalendar or vCard document received from the provider.
    raw: String,
}

pub(crate) async fn objects(
    state: Server,
    user: i64,
    kind: Kind,
    params: Result<Query<ObjectQuery>, QueryRejection>,
) -> Result<Json<Vec<DavObject>>, ApiError> {
    let page = ObjectPage::parse(kind, params)?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    cached_objects(&mailbox.db, kind, page).await.map(Json)
}

struct ObjectPage {
    limit: i64,
    after: i64,
    search: String,
    offset: i64,
    collection_id: Option<i64>,
}

impl ObjectPage {
    fn parse(
        kind: Kind,
        params: Result<Query<ObjectQuery>, QueryRejection>,
    ) -> Result<Self, ApiError> {
        let Query(params) = params.map_err(|_| invalid("Invalid DAV list query."))?;
        let limit = params.limit.unwrap_or(50);
        let after = params.after_id.unwrap_or(0);
        let search = params.query.as_deref().unwrap_or_default().trim();
        let offset = params.offset.unwrap_or_default();
        let max = if kind == Kind::Carddav { 500 } else { 200 };
        if !(1..=max).contains(&limit)
            || after < 0
            || offset < 0
            || params.collection_id.is_some_and(|id| id < 1)
            || search.len() > 512
            || search.contains('\0')
        {
            return Err(invalid(format!(
                "Use a valid local ID, a page size from 1 through {max}, and a query up to 512 bytes."
            )));
        }
        Ok(Self {
            limit,
            after,
            search: search.to_lowercase(),
            offset,
            collection_id: params.collection_id,
        })
    }
}

async fn cached_objects<'e>(
    conn: impl Executor<'e, Database = Sqlite>,
    kind: Kind,
    page: ObjectPage,
) -> Result<Vec<DavObject>, ApiError> {
    sqlx::query_as(
        "SELECT o.id,o.collection_id,c.name AS collection_name,o.etag,o.summary
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind=? AND o.id>? AND (? IS NULL OR c.id=?) AND instr(o.search_text,?)>0
         ORDER BY o.id LIMIT ? OFFSET ?",
    )
    .bind(kind.collection_kind())
    .bind(page.after)
    .bind(page.collection_id)
    .bind(page.collection_id)
    .bind(page.search)
    .bind(page.limit)
    .bind(page.offset)
    .fetch_all(conn)
    .await
    .map_err(ApiError::internal)
}

pub(crate) async fn object(
    db: &SqlitePool,
    kind: Kind,
    id: i64,
) -> Result<Json<ObjectDetail>, ApiError> {
    let record = sqlx::query_as(
        "SELECT o.id,o.collection_id,c.name AS collection_name,o.etag,o.summary,o.raw
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind=? AND o.id=?",
    )
    .bind(kind.collection_kind())
    .bind(id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)?;
    record.map(Json).ok_or_else(not_found)
}

/// An array of cached calendar objects without `start` and `end`,
/// or a page of event occurrences with both bounds.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavCalendarList")]
#[serde(untagged)]
enum CalendarList {
    Objects(Vec<DavObject>),
    Range(calendar_read::Page),
}

/// The cached calendar object for a numeric ID, or one event occurrence for an occurrence ID.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavCalendarDetail")]
#[serde(untagged)]
enum CalendarDetail {
    Object(ObjectDetail),
    Occurrence(calendar_read::Occurrence),
}

/// Read cached events from one calendar. Supply both range bounds to expand occurrences.
async fn list_collection_events(
    actor: Actor,
    state: State<Server>,
    Path(Resource { id }): Path<Resource<i64>>,
    params: Result<Query<ObjectQuery>, QueryRejection>,
) -> Result<Json<CalendarList>, ApiError> {
    let Query(mut query) = params.map_err(|_| invalid("Invalid calendar list query."))?;
    if query.collection_id.is_some_and(|other| other != id) {
        return Err(invalid("The collection filter must match the calendar ID."));
    }
    let mailbox = state
        .store
        .mailbox(actor.0)
        .await
        .map_err(ApiError::internal)?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM collections WHERE id=? AND kind='calendar')",
    )
    .bind(id)
    .fetch_one(&mailbox.db)
    .await
    .map_err(ApiError::internal)?;
    if !exists {
        return Err(not_found());
    }
    query.collection_id = Some(id);
    list_calendar_objects(actor, state, Ok(Query(query))).await
}

/// List cached calendar objects, or expand occurrences when both range bounds are supplied.
async fn list_calendar_objects(
    Actor(user): Actor,
    State(state): State<Server>,
    params: Result<Query<ObjectQuery>, QueryRejection>,
) -> Result<Json<CalendarList>, ApiError> {
    let Query(query) = params.map_err(|_| invalid("Invalid calendar list query."))?;
    let (start, end) = match (&query.start, &query.end) {
        (None, None) => {
            let Json(items) = objects(state, user, Kind::Caldav, Ok(Query(query))).await?;
            return Ok(Json(CalendarList::Objects(items)));
        }
        (Some(start), Some(end)) => (start, end),
        _ => return Err(invalid("Provide both start and end for a calendar range.")),
    };
    let filter = query.query.as_deref().unwrap_or_default();
    let limit = query.limit.unwrap_or(100);
    let offset = query.offset.unwrap_or_default();
    if !(1..=200).contains(&limit)
        || offset < 0
        || query.after_id.is_some()
        || query.collection_id.is_some_and(|id| id < 1)
        || filter.len() > 1000
        || filter.contains('\0')
    {
        return Err(invalid(
            "Use a valid calendar range query, collection and page size.",
        ));
    }
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let page = calendar_read::calendar_range(
        &mailbox.db,
        start,
        end,
        filter,
        query.collection_id,
        offset as usize,
        limit as usize,
    )
    .await?;
    Ok(Json(CalendarList::Range(page)))
}

/// Read a cached calendar object by numeric ID, or a calendar occurrence by its exposed ID.
async fn get_calendar_object(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<String>,
) -> Result<Json<CalendarDetail>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    if id.contains(':') && id.len() <= 200 {
        return Ok(Json(CalendarDetail::Occurrence(
            calendar_read::occurrence(&mailbox.db, &id).await?,
        )));
    }
    let id = id
        .parse()
        .map_err(|_| invalid("Invalid calendar object ID."))?;
    let Json(item) = object(&mailbox.db, Kind::Caldav, id).await?;
    Ok(Json(CalendarDetail::Object(item)))
}

/// List and search cached contacts.
async fn list_contacts(
    Actor(user): Actor,
    State(state): State<Server>,
    params: Result<Query<ObjectQuery>, QueryRejection>,
) -> Result<(HeaderMap, Json<Vec<contacts::ListEntry>>), ApiError> {
    let page = ObjectPage::parse(Kind::Carddav, params)?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let (entries, next) = contacts::list_entries(&mailbox.db, page).await?;
    let mut headers = HeaderMap::new();
    if let Some(next) = next {
        headers.insert("x-next-after-id", HeaderValue::from(next));
    }
    Ok((headers, Json(entries)))
}

/// Read a cached contact and its original vCard.
pub(crate) async fn get_contact(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
) -> Result<Json<contacts::Detail>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let Json(object) = object(&mailbox.db, Kind::Carddav, id).await?;
    contacts::detail(object).map(Json)
}
