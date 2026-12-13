use axum::{
    Json,
    extract::{Path, Query, State},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    api::Actor,
    dav::{self, Collection, DavObject, Kind, ObjectDetail, ObjectQuery, calendar_read, contacts},
};

use super::mail::SyncJobs;
use super::{Context, EmptyArgs, ToolError};

/// A cached calendar or address book.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct McpCollection {
    /// Local collection ID.
    id: i64,
    /// CalDAV or CardDAV account ID.
    account_id: i64,
    /// Display name.
    name: String,
    /// Display color from the provider, when set.
    color: Option<String>,
    /// Whether the provider advertises any write privileges for it.
    writable: bool,
    /// Most recent successful refresh in Unix seconds, or null.
    last_synced_at: Option<i64>,
    /// Whether the most recent refresh failed.
    has_sync_error: bool,
}

impl From<Collection> for McpCollection {
    fn from(value: Collection) -> Self {
        Self {
            id: value.id,
            account_id: value.service_id,
            name: value.name,
            color: value.color,
            writable: value.writable,
            last_synced_at: value.last_synced_at,
            has_sync_error: value.last_error.is_some(),
        }
    }
}

/// Cached calendars.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct CalendarCollections {
    /// Calendars in the local index.
    calendars: Vec<McpCollection>,
    /// The user's default calendar for new events, or null.
    default_calendar_id: Option<i64>,
}

/// Cached address books.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct AddressBooks {
    /// Address books in the local index.
    address_books: Vec<McpCollection>,
    /// The user's default address book for new contacts, or null.
    default_address_book_id: Option<i64>,
}

pub(super) async fn calendars(
    ctx: Context<'_>,
    _: EmptyArgs,
) -> Result<CalendarCollections, ToolError> {
    let Json(items) = dav::list_calendars(Actor(ctx.user), State(ctx.server.clone())).await?;
    let mailbox = ctx.mailbox().await?;
    let default_calendar_id =
        dav::preferences::preferred_collection_id(&mailbox.db, Kind::Caldav).await?;
    Ok(CalendarCollections {
        calendars: items.into_iter().map(Into::into).collect(),
        default_calendar_id,
    })
}

pub(super) async fn address_books(
    ctx: Context<'_>,
    _: EmptyArgs,
) -> Result<AddressBooks, ToolError> {
    let Json(items) = dav::list_address_books(Actor(ctx.user), State(ctx.server.clone())).await?;
    let mailbox = ctx.mailbox().await?;
    let default_address_book_id =
        dav::preferences::preferred_collection_id(&mailbox.db, Kind::Carddav).await?;
    Ok(AddressBooks {
        address_books: items.into_iter().map(Into::into).collect(),
        default_address_book_id,
    })
}

/// One cached calendar object or contact.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct ObjectId {
    /// Local numeric object ID from a search or list result.
    #[schemars(range(min = 1))]
    id: i64,
}

impl ObjectId {
    fn checked(self) -> Result<i64, ToolError> {
        if self.id < 1 {
            return Err(ToolError::Invalid("Use a positive local object ID."));
        }
        Ok(self.id)
    }
}

pub(super) async fn calendar_get(
    ctx: Context<'_>,
    input: ObjectId,
) -> Result<ObjectDetail, ToolError> {
    let mailbox = ctx.mailbox().await?;
    let Json(item) = dav::object(&mailbox.db, Kind::Caldav, input.checked()?).await?;
    Ok(item)
}

pub(super) async fn contacts_get(
    ctx: Context<'_>,
    input: ObjectId,
) -> Result<contacts::Detail, ToolError> {
    let Json(item) = dav::get_contact(
        Actor(ctx.user),
        State(ctx.server.clone()),
        Path(input.checked()?),
    )
    .await?;
    Ok(item)
}

/// Calendar range to expand.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct EventsArgs {
    /// Range start as an RFC 3339 date-time.
    #[schemars(extend("format" = "date-time"))]
    start: String,
    /// Exclusive range end as an RFC 3339 date-time, up to 366 days after start.
    #[schemars(extend("format" = "date-time"))]
    end: String,
    /// Optional text filter.
    #[serde(default)]
    #[schemars(length(max = 1000))]
    query: String,
    /// Calendar to read. Omit for all calendars.
    #[schemars(range(min = 1))]
    calendar_id: Option<i64>,
    /// Page size, 1 through 200. Defaults to 100.
    #[serde(default = "event_limit")]
    #[schemars(range(min = 1, max = 200))]
    limit: u32,
    /// Occurrences to skip. Use nextOffset from the previous page.
    #[serde(default)]
    offset: u32,
}

fn event_limit() -> u32 {
    100
}

pub(super) async fn events(
    ctx: Context<'_>,
    input: EventsArgs,
) -> Result<calendar_read::Page, ToolError> {
    if input.calendar_id.is_some_and(|id| id < 1)
        || !(1..=200).contains(&input.limit)
        || input.query.len() > 1000
        || input.query.contains('\0')
        || input.start.len() > 64
        || input.end.len() > 64
    {
        return Err(ToolError::Invalid(
            "Use a valid calendar range, collection ID and page size.",
        ));
    }
    let mailbox = ctx.mailbox().await?;
    Ok(calendar_read::calendar_range(
        &mailbox.db,
        &input.start,
        &input.end,
        &input.query,
        input.calendar_id,
        input.offset as usize,
        input.limit as usize,
    )
    .await?)
}

/// Calendar object search.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct CalendarSearchArgs {
    /// Text to find. Empty lists all objects.
    #[serde(default)]
    #[schemars(length(max = 512))]
    query: String,
    /// Calendar to search. Omit for all calendars.
    #[schemars(range(min = 1))]
    calendar_id: Option<i64>,
    /// Page size, 1 through 100. Defaults to 50.
    #[serde(default = "search_limit")]
    #[schemars(range(min = 1, max = 100))]
    limit: u32,
    /// Items to skip. Use nextOffset from the previous page.
    #[serde(default)]
    offset: u32,
}

/// Contact search.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactsSearchArgs {
    /// Text to find in cached contact fields. Empty lists all contacts.
    #[serde(default)]
    #[schemars(length(max = 512))]
    query: String,
    /// Address book to search. Omit for all address books.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
    /// Page size, 1 through 100. Defaults to 50.
    #[serde(default = "search_limit")]
    #[schemars(range(min = 1, max = 100))]
    limit: u32,
    /// Items to skip. Use nextOffset from the previous page.
    #[serde(default)]
    offset: u32,
}

fn search_limit() -> u32 {
    50
}

/// One page of cached calendar objects or contacts.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct McpDavPage {
    /// Matching objects.
    items: Vec<DavObject>,
    /// Offset of the next page, or null on the last page.
    next_offset: Option<u32>,
}

async fn search(
    ctx: Context<'_>,
    kind: Kind,
    collection_id: Option<i64>,
    query: String,
    limit: u32,
    offset: u32,
) -> Result<McpDavPage, ToolError> {
    if !(1..=100).contains(&limit) {
        return Err(ToolError::Invalid("Use a page size from 1 to 100."));
    }
    let Json(mut items) = dav::objects(
        ctx.server.clone(),
        ctx.user,
        kind,
        Ok(Query(ObjectQuery {
            query: Some(query),
            collection_id,
            limit: Some(i64::from(limit) + 1),
            offset: Some(i64::from(offset)),
            after_id: None,
            start: None,
            end: None,
        })),
    )
    .await?;
    let next_offset = super::mail::next_page(&mut items, offset, limit);
    Ok(McpDavPage { items, next_offset })
}

pub(super) async fn calendar_search(
    ctx: Context<'_>,
    input: CalendarSearchArgs,
) -> Result<McpDavPage, ToolError> {
    search(
        ctx,
        Kind::Caldav,
        input.calendar_id,
        input.query,
        input.limit,
        input.offset,
    )
    .await
}

pub(super) async fn contacts_search(
    ctx: Context<'_>,
    input: ContactsSearchArgs,
) -> Result<McpDavPage, ToolError> {
    search(
        ctx,
        Kind::Carddav,
        input.address_book_id,
        input.query,
        input.limit,
        input.offset,
    )
    .await
}

pub(super) async fn calendar_sync(ctx: Context<'_>, _: EmptyArgs) -> Result<SyncJobs, ToolError> {
    sync(ctx, Kind::Caldav).await
}

pub(super) async fn contacts_sync(ctx: Context<'_>, _: EmptyArgs) -> Result<SyncJobs, ToolError> {
    sync(ctx, Kind::Carddav).await
}

async fn sync(ctx: Context<'_>, kind: Kind) -> Result<SyncJobs, ToolError> {
    crate::auth::rate_limit_for(
        &ctx.server.store,
        ctx.source,
        &format!("mcp-dav-sync:{}", ctx.user),
        20,
        60_000,
    )
    .await?;
    let job_ids = dav::enqueue_kind(ctx.server, ctx.user, kind).await?;
    Ok(SyncJobs { job_ids })
}

/// Editable contact fields.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactFields {
    /// Supported vCard properties.
    fields: Vec<ContactField>,
    /// Rules for custom X- properties.
    custom_properties: &'static str,
}

/// One editable vCard property.
#[derive(Serialize, JsonSchema)]
struct ContactField {
    /// Lowercase vCard property name, such as `email` or `adr`.
    name: &'static str,
    /// Value component names, in order.
    components: &'static [&'static str],
}

pub(super) async fn field_schema(_: Context<'_>, _: EmptyArgs) -> Result<ContactFields, ToolError> {
    let fields = contacts::SUPPORTED_FIELDS
        .iter()
        .map(|name| ContactField {
            name,
            components: match *name {
                "n" => &["family", "given", "additional", "prefix", "suffix"],
                "adr" => &[
                    "poBox",
                    "extended",
                    "street",
                    "locality",
                    "region",
                    "postalCode",
                    "country",
                ],
                "org" => &["organization", "organizationalUnit"],
                "gender" => &["sex", "identity"],
                "categories" | "nickname" => &["values"],
                _ => &["value"],
            },
        })
        .collect();
    Ok(ContactFields {
        fields,
        custom_properties: "Editable X- properties use letters, numbers and hyphens. Provider and group bookkeeping fields are reserved.",
    })
}
