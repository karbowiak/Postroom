use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, header},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    api::{Actor, Body},
    dav::{calendar, contacts},
};

use super::{Context, ToolError};

fn review(id: i64, etag: &str) -> Result<(Path<i64>, HeaderMap), ToolError> {
    if id < 1 || etag.len() > 1024 {
        return Err(ToolError::Invalid(
            "Supply the local object ID and its current strong ETag.",
        ));
    }
    let tag = HeaderValue::from_str(etag)
        .map_err(|_| ToolError::Invalid("Supply the current strong ETag."))?;
    let mut headers = HeaderMap::new();
    headers.insert(header::IF_MATCH, tag);
    Ok((Path(id), headers))
}

/// A new calendar event.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct CalendarCreate {
    /// Calendar for the event. Defaults to the default calendar or the first writable calendar.
    #[schemars(range(min = 1))]
    calendar_id: Option<i64>,
    /// Event title of up to 500 bytes. It cannot be empty.
    summary: String,
    /// Location text of up to 1000 bytes.
    location: Option<String>,
    /// Description of up to 20000 bytes.
    description: Option<String>,
    /// Whether the event uses dates without a time.
    #[serde(default)]
    all_day: bool,
    /// Start: `YYYY-MM-DD` for an all-day event, or an RFC 3339 time with an offset or `Z`.
    start: String,
    /// Exclusive end in the same format as `start`. It must be after the start.
    end: String,
}

pub(super) async fn calendar_create(
    ctx: Context<'_>,
    input: CalendarCreate,
) -> Result<calendar::Saved, ToolError> {
    let (_, Json(result)) = calendar::create(
        Actor(ctx.user),
        State(ctx.server.clone()),
        Body(calendar::Create {
            calendar_id: input.calendar_id,
            summary: input.summary,
            location: input.location,
            description: input.description,
            all_day: input.all_day,
            start: input.start,
            end: input.end,
            alerts: None,
        }),
    )
    .await?;
    Ok(result)
}

/// Event changes. Omitted fields keep their values.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CalendarPatch {
    /// Event title of up to 500 bytes. It cannot be empty.
    summary: Option<String>,
    /// Location text of up to 1000 bytes. An empty string removes it.
    location: Option<String>,
    /// Description of up to 20000 bytes. An empty string removes it.
    description: Option<String>,
    /// Whether the event uses dates without a time.
    all_day: Option<bool>,
    /// New start: `YYYY-MM-DD` for an all-day event, or an RFC 3339 time with an offset or `Z`.
    start: Option<String>,
    /// New exclusive end in the same format as `start`. When omitted, the event keeps its length.
    end: Option<String>,
}

/// A reviewed change to a saved event or series.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct CalendarUpdate {
    /// Local calendar object ID from calendar_get or a search.
    #[schemars(range(min = 1))]
    id: i64,
    /// Current strong ETag from calendar_get.
    #[schemars(length(max = 1024))]
    etag: String,
    /// Fields to change.
    patch: CalendarPatch,
}

pub(super) async fn calendar_update(
    ctx: Context<'_>,
    input: CalendarUpdate,
) -> Result<calendar::Saved, ToolError> {
    let (path, headers) = review(input.id, &input.etag)?;
    let patch = input.patch;
    let Json(result) = calendar::update(
        Actor(ctx.user),
        State(ctx.server.clone()),
        path,
        headers,
        Body(calendar::Patch {
            calendar_id: None,
            changes: calendar::Changes {
                summary: patch.summary,
                location: patch.location,
                description: patch.description,
                all_day: patch.all_day,
                start: patch.start,
                end: patch.end,
                alerts: None,
            },
        }),
    )
    .await?;
    Ok(result)
}

/// A reviewed calendar object or contact to delete.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct DeleteDavObject {
    /// Local object ID.
    #[schemars(range(min = 1))]
    id: i64,
    /// Current strong ETag from calendar_get or contacts_get.
    #[schemars(length(max = 1024))]
    etag: String,
}

pub(super) async fn calendar_delete(
    ctx: Context<'_>,
    input: DeleteDavObject,
) -> Result<contacts::Removed, ToolError> {
    let (path, headers) = review(input.id, &input.etag)?;
    let Json(result) = calendar::delete(
        Actor(ctx.user),
        State(ctx.server.clone()),
        path,
        headers,
        Ok(Query(calendar::DeleteQuery { occurrence: None })),
    )
    .await?;
    Ok(result)
}

/// A new contact.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactsCreate {
    /// Address book for the contact. Defaults to the default or first writable address book.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
    /// Display name (vCard FN) of up to 500 bytes. When empty, the server builds a name from the
    /// name, company or email.
    display_name: Option<String>,
    /// Editable fields, up to 500. See contacts_field_schema.
    #[schemars(length(max = 500))]
    fields: Option<Vec<contacts::Field>>,
    /// Inline JPEG, PNG, GIF or WebP data URL.
    photo: Option<String>,
}

pub(super) async fn contacts_create(
    ctx: Context<'_>,
    input: ContactsCreate,
) -> Result<contacts::Saved, ToolError> {
    let (_, Json(result)) = contacts::create(
        Actor(ctx.user),
        State(ctx.server.clone()),
        Body(contacts::Input {
            address_book_id: input.address_book_id,
            changes: contacts::Changes {
                display_name: input.display_name,
                fields: input.fields,
                photo: input.photo.map(Some),
            },
        }),
    )
    .await?;
    Ok(result)
}

/// Contact changes. Omitted fields keep their values.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContactPatch {
    /// Display name (vCard FN) of up to 500 bytes. When empty, the server builds a name from the
    /// name, company or email.
    display_name: Option<String>,
    /// Full list of editable fields, including custom `x-` fields. The server removes an editable
    /// field that the list omits and keeps vCard properties that `fields` does not show.
    /// Keep the IDs of retained fields. Up to 500 fields.
    #[schemars(length(max = 500))]
    fields: Option<Vec<contacts::Field>>,
    /// Omit to keep the current photo. Provide null to remove it.
    #[serde(default, deserialize_with = "contacts::present")]
    #[schemars(with = "Option<String>")]
    photo: Option<Option<String>>,
}

/// A reviewed change to a contact.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct ContactsUpdate {
    /// Local contact ID from contacts_get or contacts_search.
    #[schemars(range(min = 1))]
    id: i64,
    /// Current strong ETag from contacts_get.
    #[schemars(length(max = 1024))]
    etag: String,
    /// Fields to change.
    patch: ContactPatch,
}

pub(super) async fn contacts_update(
    ctx: Context<'_>,
    input: ContactsUpdate,
) -> Result<contacts::Saved, ToolError> {
    let (path, headers) = review(input.id, &input.etag)?;
    let Json(result) = contacts::update(
        Actor(ctx.user),
        State(ctx.server.clone()),
        path,
        headers,
        Body(contacts::Input {
            address_book_id: None,
            changes: contacts::Changes {
                display_name: input.patch.display_name,
                fields: input.patch.fields,
                photo: input.patch.photo,
            },
        }),
    )
    .await?;
    Ok(result)
}

pub(super) async fn contacts_delete(
    ctx: Context<'_>,
    input: DeleteDavObject,
) -> Result<contacts::Removed, ToolError> {
    let (path, headers) = review(input.id, &input.etag)?;
    let Json(result) =
        contacts::delete(Actor(ctx.user), State(ctx.server.clone()), path, headers).await?;
    Ok(result)
}
