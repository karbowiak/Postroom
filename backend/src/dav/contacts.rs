use schemars::JsonSchema;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    io::Read,
};

use aide::axum::{ApiRouter, routing};
use anyhow::{Result, ensure};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose, read::DecoderReader};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use uuid::Uuid;

use super::{
    Body, DavObject, Kind, ObjectDetail, ObjectPage, cached_objects, content, invalid, not_found,
    write,
};
use crate::api::{Actor, ApiError, Server};
use crate::storage::Store;

pub(crate) use super::write::{
    ContactReview, ContactSnapshot, ContactWriteProblem, delete_reviewed_contact,
    save_reviewed_contact, verify_reviewed_contact, verify_saved_contact,
};

/// Contact details for list views.
#[derive(Clone, Default, Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavContactListMetadata")]
#[serde(rename_all = "camelCase")]
pub(super) struct ListMetadata {
    /// Whether a supported, validated embedded image is available from the cached photo route.
    has_photo: bool,
    /// SHA-256 of the displayed image. Null when there is no supported embedded photo.
    photo_version: Option<String>,
    /// The first decoded vCard note, at most 240 Unicode characters.
    #[schemars(length(max = 240))]
    note_preview: Option<String>,
}

/// A cached contact with its list details.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactListEntry")]
pub(super) struct ListEntry {
    #[serde(flatten)]
    object: DavObject,
    #[serde(flatten)]
    metadata: ListMetadata,
}

pub(super) async fn list_entries(
    db: &SqlitePool,
    page: ObjectPage,
) -> Result<(Vec<ListEntry>, Option<i64>), ApiError> {
    let limit = page.limit;
    let lookahead = ObjectPage {
        limit: limit + 1,
        ..page
    };
    let mut rows = cached_objects(db, Kind::Carddav, lookahead).await?;
    let next = if rows.len() > limit as usize {
        rows.pop();
        rows.last().map(|row| row.id)
    } else {
        None
    };
    let entries = rows
        .into_iter()
        .map(|mut object| {
            // Every stored vCard summary carries its list projection (content::project).
            let metadata = object.summary.contact_list.take().unwrap_or_default();
            ListEntry { object, metadata }
        })
        .collect();
    Ok((entries, next))
}

pub(super) fn list_metadata(properties: &[content::Line<'_>], note: Option<&str>) -> ListMetadata {
    let photo_version = properties
        .iter()
        .filter(|property| property.name == "PHOTO")
        .find_map(|property| {
            let mut digest = Sha256::new();
            read_photo(property, |bytes| digest.update(bytes))?;
            Some(data_encoding::HEXLOWER.encode(&digest.finalize()))
        });
    ListMetadata {
        has_photo: photo_version.is_some(),
        photo_version,
        note_preview: note.map(|value| value.chars().take(240).collect()),
    }
}

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/contacts",
            routing::post_with(create, |op| {
                op.summary("Create a contact.")
                    .description(
                        "Writes a new vCard 3.0 contact to the CardDAV provider and caches the saved version. \
                         Without `addressBookId`, the server uses the default address book or the first writable address book. \
                         Returns 400 for invalid fields, 403 for a read-only address book, 404 for an unknown address book, \
                         and 502 when the provider request fails.",
                    )
                    .response::<201, Json<Saved>>()
            }),
        )
        .api_route(
            "/api/contacts/{id}",
            routing::patch_with(update, |op| {
                super::reviewed_write(op)
                    .summary("Change or move a contact.")
                    .description(
                        "Changes the contact on the CardDAV provider and updates the cache. \
                         A different `addressBookId` copies the contact to that address book and then deletes the original. \
                         Returns 409 when the provider version changed and 412 when `If-Match` does not match the cache.",
                    )
            })
            .delete_with(delete, |op| {
                super::reviewed_write(op)
                    .summary("Delete a contact.")
                    .description(
                        "Deletes the contact on the CardDAV provider and from the cache. \
                         Returns 409 when the provider version changed and 412 when `If-Match` does not match the cache.",
                    )
            }),
        )
        .api_route(
            "/api/contacts/lookup",
            routing::get_with(lookup, |op| {
                op.summary("Find a cached contact by email address.")
                    .description(
                        "Returns the cached contact with the lowest ID that has this email address. \
                         The match ignores letter case. \
                         The field `contact` is null when no contact matches. \
                         Returns 400 for an invalid address.",
                    )
            }),
        )
        .api_route(
            "/api/contacts/{id}/photo",
            routing::get_with(photo, |op| {
                super::request_header(
                    super::id_parameter(op),
                    "If-None-Match",
                    "A cached photo validator.",
                )
                .summary("Read the photo of a contact.")
                .description(
                    "Returns the first embedded JPEG, PNG, GIF or WebP photo of the cached contact. \
                     The response has an `ETag`, and a matching `If-None-Match` returns 304. \
                     Returns 404 when the contact has no supported embedded photo.",
                )
                .response_with::<200, axum::body::Bytes, _>(|mut response| {
                    let doc = response.inner();
                    if let Some(media) = doc.content.shift_remove("application/octet-stream") {
                        for mime in ["image/jpeg", "image/png", "image/gif", "image/webp"] {
                            doc.content.insert(mime.into(), media.clone());
                        }
                    }
                    doc.headers.insert(
                        "ETag".into(),
                        super::response_header::<String>("Validator for this cached photo."),
                    );
                    response
                })
                .response::<304, ()>()
            }),
        )
}

/// One editable vCard property of a contact.
#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema, PartialEq)]
#[schemars(rename = "DavContactField")]
pub(crate) struct Field {
    /// Position of the property in the saved vCard. Keep it to change a field, or omit it for a new field.
    id: Option<String>,
    /// Lowercase vCard property name, such as `email`, `tel` or `adr`.
    name: String,
    /// Lowercase TYPE values, such as `work` or `cell`. Up to 10.
    #[serde(default)]
    types: Vec<String>,
    /// Whether this is the preferred value of its kind.
    #[serde(default)]
    pref: bool,
    /// Custom label of up to 200 bytes, such as an Apple `X-ABLabel`.
    #[serde(default)]
    label: String,
    /// Up to 10 values. Structured properties, such as `n`, `adr` and `nickname`, hold one value per component.
    value: Vec<String>,
}

/// Contact fields to change. Omitted fields keep their current values.
#[derive(Default, Deserialize, JsonSchema)]
#[schemars(rename = "DavContactChanges")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Changes {
    /// Display name (vCard FN) of up to 500 bytes. When empty, the server builds a name from the name, company or email.
    pub(crate) display_name: Option<String>,
    /// Full list of editable fields, including custom `x-` fields. The server removes an editable field that the list omits
    /// and keeps vCard properties that `fields` does not show. Up to 500 fields.
    pub(crate) fields: Option<Vec<Field>>,
    /// Inline JPEG, PNG, GIF or WebP data URL. Null removes an existing photo.
    #[serde(default, deserialize_with = "present")]
    #[schemars(with = "Option<String>")]
    pub(crate) photo: Option<Option<String>>,
}

pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(d).map(Some)
}

/// Contact fields and an optional address book.
#[derive(Deserialize, JsonSchema)]
#[schemars(rename = "DavContactInput")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    /// Address book for a new contact, or the address book to move a contact to. A new contact defaults to the default or first writable address book.
    pub(crate) address_book_id: Option<i64>,
    #[serde(flatten)]
    pub(crate) changes: Changes,
}

/// A cached contact with its original vCard and editable fields.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactDetail")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Detail {
    #[serde(flatten)]
    object: ObjectDetail,
    /// Display name of the address book.
    address_book: String,
    /// Local ID of the address book.
    address_book_id: i64,
    /// Display name of the contact.
    display_name: String,
    /// Same value as `displayName`.
    name: String,
    /// Provider ETag of the cached version, or an empty string when there is none.
    version: String,
    /// Email addresses in vCard order.
    emails: Vec<String>,
    /// Phone numbers in vCard order.
    phones: Vec<String>,
    /// Whether the contact has a supported embedded photo.
    has_photo: bool,
    /// Editable vCard properties. Send them back in `fields` to change the contact.
    fields: Vec<Field>,
}

/// The saved contact.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactSaved")]
pub(crate) struct Saved {
    /// The saved contact.
    contact: Detail,
    /// Present when the server copied the contact to the new address book but could not delete the original.
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

pub(crate) fn detail(object: ObjectDetail) -> Result<Detail, ApiError> {
    let lines = content::unfold(&object.raw).map_err(ApiError::internal)?;
    let properties = lines
        .iter()
        .map(|line| content::line(line))
        .collect::<Result<Vec<_>>>()
        .map_err(ApiError::internal)?;
    let display_name = object.object.summary.title.clone();
    let mut emails = Vec::new();
    let mut phones = Vec::new();
    for property in &properties {
        match property.name.as_str() {
            "EMAIL" => emails.push(content::decoded(property.value)),
            "TEL" => phones.push(content::decoded(property.value)),
            _ => {}
        }
    }
    Ok(Detail {
        address_book: object.object.collection_name.clone(),
        address_book_id: object.object.collection_id,
        name: display_name.clone(),
        display_name,
        version: object.object.etag.clone().unwrap_or_default(),
        has_photo: properties
            .iter()
            .any(|line| line.name == "PHOTO" && read_photo(line, |_| {}).is_some()),
        fields: fields(&properties),
        object,
        emails,
        phones,
    })
}

pub(crate) async fn create(
    Actor(user): Actor,
    State(state): State<Server>,
    Body(input): Body<Input>,
) -> Result<(StatusCode, Json<Saved>), ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::destination(&mailbox.db, Kind::Carddav, input.address_book_id).await?;
    let uid = Uuid::new_v4().to_string();
    let skeleton = format!(
        "BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Postroom//EN\r\nUID:{uid}\r\nEND:VCARD\r\n"
    );
    let raw = patch(&skeleton, input.changes)?;
    let filename = format!("{uid}.vcf");
    let Json(object) = write::put(
        &mailbox.db,
        &state.store,
        user,
        Kind::Carddav,
        &target,
        write::Put::New(&filename),
        raw,
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(Saved {
            contact: detail(object)?,
            warning: None,
        }),
    ))
}

pub(crate) async fn update(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    Body(input): Body<Input>,
) -> Result<Json<Saved>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::existing(&mailbox.db, Kind::Carddav, id).await?;
    let reviewed = target.reviewed(&headers)?;
    let changes = input.changes;
    let destination = input
        .address_book_id
        .filter(|id| *id != target.cached.collection_id);
    let empty =
        changes.display_name.is_none() && changes.fields.is_none() && changes.photo.is_none();
    if empty && destination.is_none() {
        return Err(invalid("Provide at least one contact field to change."));
    }
    let original = target.cached.raw.as_deref().ok_or_else(not_found)?;
    let raw = if empty {
        original.to_owned()
    } else {
        patch(original, changes)?
    };
    if let Some(destination) = destination {
        let (object, warning) = write::move_to(
            &mailbox.db,
            &state.store,
            user,
            Kind::Carddav,
            target,
            &headers,
            write::MoveDestination {
                collection_id: destination,
                raw,
            },
        )
        .await?;
        return Ok(Json(Saved {
            contact: detail(object)?,
            warning,
        }));
    }
    let Json(object) = write::put(
        &mailbox.db,
        &state.store,
        user,
        Kind::Carddav,
        &target,
        write::Put::Update(reviewed),
        raw,
    )
    .await?;
    Ok(Json(Saved {
        contact: detail(object)?,
        warning: None,
    }))
}

/// Confirmation that the provider and the cache no longer hold the object.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavRemoved")]
pub(crate) struct Removed {
    /// Always true.
    pub ok: bool,
}

pub(crate) async fn delete(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> Result<Json<Removed>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::existing(&mailbox.db, Kind::Carddav, id).await?;
    write::delete(
        &mailbox.db,
        &state.store,
        user,
        Kind::Carddav,
        target,
        &headers,
    )
    .await?;
    Ok(Json(Removed { ok: true }))
}

/// The email address to find.
#[derive(Deserialize, JsonSchema)]
struct LookupQuery {
    /// Email address of up to 320 bytes.
    email: String,
}

/// A contact that has the requested email address.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactMatch")]
struct Match {
    /// Local contact ID.
    id: i64,
    /// Display name of the contact.
    name: String,
}

/// The result of an email address lookup.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactLookup")]
struct Lookup {
    /// The matching contact, or null when none matches.
    contact: Option<Match>,
}

async fn lookup(
    Actor(user): Actor,
    State(state): State<Server>,
    query: Result<Query<LookupQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Lookup>, ApiError> {
    let email = query
        .map_err(|_| invalid("Provide a valid email address."))?
        .0
        .email;
    let Some((local, domain)) = email.trim().split_once('@') else {
        return Err(invalid("Provide a valid email address."));
    };
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || email.len() > 320
        || email
            .trim()
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(invalid("Provide a valid email address."));
    }
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let found: Option<(i64, String)> = sqlx::query_as(
        "SELECT o.id,json_extract(o.summary,'$.title') FROM items o
         JOIN collections c ON c.id=o.collection_id WHERE c.kind='address_book' AND EXISTS (
           SELECT 1 FROM json_each(o.summary,'$.fields.emails') e
           WHERE lower(e.value)=? OR lower(e.value)='mailto:' || ?
         ) ORDER BY o.id LIMIT 1",
    )
    .bind(email.trim().to_lowercase())
    .bind(email.trim().to_lowercase())
    .fetch_optional(&mailbox.db)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(Lookup {
        contact: found.map(|(id, name)| Match { id, name }),
    }))
}

async fn photo(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::existing(&mailbox.db, Kind::Carddav, id).await?;
    let lines = content::unfold(target.cached.raw.as_deref().ok_or_else(not_found)?)
        .map_err(ApiError::internal)?;
    let (mime, bytes) = lines
        .iter()
        .filter_map(|line| content::line(line).ok())
        .filter(|line| line.name == "PHOTO")
        .find_map(|line| decode_photo(&line))
        .ok_or_else(not_found)?;
    let etag = format!(
        "\"photo-{id}-{}\"",
        data_encoding::HEXLOWER.encode(&Sha256::digest(&bytes))
    );
    let cached = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(',')
                .map(str::trim)
                .any(|tag| tag == "*" || tag.trim_start_matches("W/") == etag)
        });
    let mut response = if cached {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([(header::CONTENT_TYPE, mime)], bytes).into_response()
    };
    let response_headers = response.headers_mut();
    response_headers.insert(header::ETAG, etag.parse().map_err(ApiError::internal)?);
    response_headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-cache"),
    );
    response_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    response_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static("default-src 'none'"),
    );
    Ok(response)
}

fn mime_type(format: &str) -> Option<&'static str> {
    Some(match format.to_ascii_lowercase().as_str() {
        "jpeg" | "jpg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

fn image_has_type(mime: &str, data: &[u8]) -> bool {
    match mime {
        "image/jpeg" => data.starts_with(&[0xff, 0xd8, 0xff]),
        "image/png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/gif" => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        "image/webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

fn inline_photo(value: &str) -> Option<(&'static str, &str)> {
    let (media, payload) = value.split_once(',')?;
    let mime = mime_type(media.strip_prefix("data:image/")?.strip_suffix(";base64")?)?;
    Some((mime, payload))
}

fn read_photo(property: &content::Line<'_>, accept: impl FnMut(&[u8])) -> Option<&'static str> {
    let (mime, payload) = match inline_photo(property.value) {
        Some(parts) => parts,
        None => {
            let encoding = property.param("ENCODING")?;
            if !encoding.eq_ignore_ascii_case("b") && !encoding.eq_ignore_ascii_case("base64") {
                return None;
            }
            (mime_type(&property.param("TYPE")?)?, property.value)
        }
    };
    verify_photo(mime, payload, accept)?;
    Some(mime)
}

fn verify_photo(mime: &str, payload: &str, mut accept: impl FnMut(&[u8])) -> Option<()> {
    let mut reader = DecoderReader::new(payload.as_bytes(), &general_purpose::STANDARD);
    let mut signature = [0; 12];
    let mut length = 0;
    while length < signature.len() {
        let count = reader.read(&mut signature[length..]).ok()?;
        if count == 0 {
            break;
        }
        length += count;
    }
    if !image_has_type(mime, &signature[..length]) {
        return None;
    }
    accept(&signature[..length]);
    let mut chunk = [0; 8192];
    loop {
        let count = reader.read(&mut chunk).ok()?;
        if count == 0 {
            return Some(());
        }
        accept(&chunk[..count]);
    }
}

fn decode_photo(property: &content::Line<'_>) -> Option<(&'static str, Vec<u8>)> {
    let mut bytes = Vec::new();
    let mime = read_photo(property, |chunk| bytes.extend_from_slice(chunk))?;
    Some((mime, bytes))
}

pub(crate) const SUPPORTED_FIELDS: &[&str] = &[
    "n",
    "nickname",
    "email",
    "tel",
    "adr",
    "org",
    "title",
    "role",
    "url",
    "impp",
    "cloud",
    "bday",
    "anniversary",
    "deathdate",
    "gender",
    "related",
    "tz",
    "lang",
    "geo",
    "categories",
    "note",
    "x-phonetic-first-name",
    "x-phonetic-last-name",
    "x-managersname",
    "x-socialprofile",
    "x-anniversary",
    "x-postroom-field",
];

fn supported(name: &str) -> bool {
    SUPPORTED_FIELDS
        .iter()
        .any(|field| field.eq_ignore_ascii_case(name))
}

fn editable(name: &str) -> bool {
    supported(name)
        || name.starts_with("X-")
            && !matches!(
                name,
                "X-ABADR"
                    | "X-ABSHOWAS"
                    | "X-ABUID"
                    | "X-ABLABEL"
                    | "X-IMAGETYPE"
                    | "X-IMAGEHASH"
                    | "X-ADDRESSBOOKSERVER-KIND"
                    | "X-ADDRESSBOOKSERVER-MEMBER"
                    | "X-APPLE-SUBADMINISTRATIVEAREA"
                    | "X-APPLE-SUBLOCALITY"
                    | "X-MS-OL-DEFAULT-POSTAL-ADDRESS"
                    | "X-EVOLUTION-FILE-AS"
                    | "X-EVOLUTION-BLOG-URL"
            )
}

fn separator(name: &str) -> Option<char> {
    match name {
        "N" | "ADR" | "ORG" | "GENDER" => Some(';'),
        "NICKNAME" | "CATEGORIES" => Some(','),
        _ => None,
    }
}

fn split_values(value: &str, separator: char) -> Vec<String> {
    let mut escaped = false;
    value
        .split(move |c| {
            if escaped {
                escaped = false;
                return false;
            }
            escaped = c == '\\';
            c == separator
        })
        .map(content::decoded)
        .collect()
}

pub(crate) const MAX_CACHED_CARD_BYTES: usize = super::transport::MAX_OBJECT;

pub(crate) fn categories(raw: &str) -> Result<BTreeSet<String>> {
    let lines = content::unfold(raw)?;
    let mut groups = BTreeSet::new();
    for raw in &lines {
        let line = content::line(raw)?;
        if line.name == "CATEGORIES" {
            groups.extend(
                split_values(line.value, ',')
                    .into_iter()
                    .filter(|name| !name.is_empty()),
            );
        }
    }
    Ok(groups)
}

pub(crate) async fn change_group(
    db: &SqlitePool,
    store: &Store,
    user: i64,
    id: i64,
    etag: &str,
    group: &str,
    add: bool,
) -> Result<bool, ContactWriteProblem> {
    let target = write::contact_target(
        db,
        ContactReview {
            id,
            etag,
            snapshot: None,
        },
    )
    .await?;
    let raw = target
        .cached
        .raw
        .as_deref()
        .ok_or(ContactWriteProblem::Unavailable)?;
    let data = set_group(raw, group, add).map_err(|_| ContactWriteProblem::Rejected)?;
    if let Some(data) = data {
        write::replace_contact(db, store, user, &target, etag, data).await?;
        Ok(true)
    } else {
        write::verify_contact(store, user, &target, etag).await?;
        Ok(false)
    }
}

fn set_group(raw: &str, group: &str, add: bool) -> Result<Option<String>> {
    let mut lines = content::unfold(raw)?;
    let folded = group.to_lowercase();
    let mut found = false;
    let mut removals = Vec::new();
    for (index, raw) in lines.iter_mut().enumerate() {
        let property = content::line(raw)?;
        if property.name != "CATEGORIES" {
            continue;
        }
        let mut names = split_values(property.value, ',');
        let before = names.len();
        names.retain(|name| name.to_lowercase() != folded);
        if names.len() == before {
            continue;
        }
        found = true;
        if add {
            return Ok(None);
        }
        if names.is_empty() {
            removals.push(index);
        } else {
            let descriptor = &raw[..raw.len() - property.value.len()];
            *raw = format!("{descriptor}{}", encode_field("CATEGORIES", &names));
        }
    }
    if add {
        let end = lines
            .len()
            .checked_sub(1)
            .ok_or_else(|| anyhow::anyhow!("empty vCard"))?;
        lines.insert(end, format!("CATEGORIES:{}", content::escape_text(group)));
    } else if found {
        for index in removals.into_iter().rev() {
            lines.remove(index);
        }
    } else {
        return Ok(None);
    }
    let changed = content::serialize(&lines);
    content::project(Kind::Carddav, &changed)?;
    Ok(Some(changed))
}

/// A single-value property that differs between the merged contacts.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavContactMergeConflict")]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergeConflict {
    /// Local ID of the source contact with the different value.
    source_id: i64,
    /// Lowercase vCard property name, such as `fn` or `bday`.
    property: String,
    /// The retained value, or a short excerpt for a long value.
    retained: String,
    /// The alternative value, or a short excerpt for a long value.
    alternative: String,
}

const SCALARS: &[&str] = &["FN", "N", "PHOTO", "BDAY", "ANNIVERSARY", "GENDER"];

pub(crate) fn merge_preview(
    primary: &str,
    sources: &[(i64, &str)],
) -> Result<(String, Vec<MergeConflict>), ApiError> {
    let parsed = |raw: &str| {
        content::project(Kind::Carddav, raw)
            .and_then(|_| content::unfold(raw))
            .map_err(|_| invalid("A cached contact contains an invalid vCard."))
    };
    let mut lines = parsed(primary)?;
    let properties = lines
        .iter()
        .map(|line| content::line(line))
        .collect::<Result<Vec<_>>>()
        .map_err(ApiError::internal)?;
    let version = properties
        .iter()
        .find(|line| line.name == "VERSION")
        .map(|line| line.value.trim().to_owned())
        .ok_or_else(not_found)?;
    let mut groups: HashSet<_> = properties
        .iter()
        .filter_map(|line| line.group.map(str::to_ascii_lowercase))
        .collect();
    let mut categories = BTreeSet::new();
    let mut scalars = HashMap::new();
    let mut seen = HashSet::new();
    for property in &properties {
        if property.name == "CATEGORIES" {
            categories.extend(split_values(property.value, ','));
        } else if SCALARS.contains(&property.name.as_str()) {
            scalars
                .entry(property.name.clone())
                .or_insert_with(|| property.value.to_owned());
        } else if property.group.is_none() {
            seen.insert(merge_signature(property));
        }
    }
    let end = lines.pop().ok_or_else(not_found)?;
    let mut conflicts = Vec::new();
    let mut group_number = 0;
    for &(source_id, raw) in sources {
        let source = parsed(raw)?;
        let properties = source
            .iter()
            .map(|line| content::line(line))
            .collect::<Result<Vec<_>>>()
            .map_err(ApiError::internal)?;
        if properties
            .iter()
            .find(|line| line.name == "VERSION")
            .is_none_or(|line| line.value.trim() != version)
        {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "Contacts use different vCard versions.".into(),
            ));
        }
        let mut remapped = HashMap::<_, String>::new();
        for (raw, property) in source.iter().zip(properties) {
            if matches!(
                property.name.as_str(),
                "BEGIN" | "END" | "VERSION" | "UID" | "PRODID" | "REV"
            ) {
                continue;
            }
            if SCALARS.contains(&property.name.as_str()) {
                if let Some(retained) = scalars.get(&property.name) {
                    if retained != property.value {
                        if conflicts.len() == 200 {
                            return Err(invalid(
                                "Too many conflicting contact fields. Review fewer sources.",
                            ));
                        }
                        let photo = property.name == "PHOTO";
                        conflicts.push(MergeConflict {
                            source_id,
                            property: property.name.to_ascii_lowercase(),
                            retained: if photo {
                                "(retained photo)".into()
                            } else {
                                merge_excerpt(retained)
                            },
                            alternative: if photo {
                                "(source photo)".into()
                            } else {
                                merge_excerpt(property.value)
                            },
                        });
                    }
                    continue;
                }
                scalars.insert(property.name.clone(), property.value.to_owned());
            }
            let rewritten;
            let raw = if property.name == "CATEGORIES" {
                let added = split_values(property.value, ',')
                    .into_iter()
                    .filter(|name| !name.is_empty() && categories.insert(name.clone()))
                    .map(|name| content::escape_text(&name))
                    .collect::<Vec<_>>();
                if added.is_empty() {
                    continue;
                }
                let descriptor = &raw[..raw.len() - property.value.len()];
                rewritten = format!("{descriptor}{}", added.join(","));
                &rewritten
            } else {
                if property.group.is_none() && !seen.insert(merge_signature(&property)) {
                    continue;
                }
                raw
            };
            if let Some(group) = property.group {
                let mapped = remapped
                    .entry(group.to_ascii_lowercase())
                    .or_insert_with(|| {
                        loop {
                            group_number += 1;
                            let name = format!("postroommerge{group_number}");
                            if groups.insert(name.clone()) {
                                break name;
                            }
                        }
                    });
                lines.push(format!("{mapped}{}", &raw[group.len()..]));
            } else {
                lines.push(raw.clone());
            }
        }
    }
    lines.push(end);
    let merged = content::serialize(&lines);
    if merged.len() > MAX_CACHED_CARD_BYTES {
        return Err(invalid(
            "The proposed contact exceeds 1 MiB. Review fewer sources.",
        ));
    }
    content::project(Kind::Carddav, &merged)
        .map_err(|_| invalid("The proposed merge does not produce a valid vCard."))?;
    Ok((merged, conflicts))
}

fn merge_signature(line: &content::Line<'_>) -> (String, Vec<String>, String) {
    let mut parameters = content::parameters(line.parameters)
        .map(|parameter| match parameter.split_once('=') {
            Some((name, value)) => format!("{}={value}", name.to_ascii_uppercase()),
            None => parameter.to_ascii_uppercase(),
        })
        .collect::<Vec<_>>();
    parameters.sort_unstable();
    (line.name.clone(), parameters, line.value.to_owned())
}

fn merge_excerpt(value: &str) -> String {
    let mut chars = value.chars();
    let mut excerpt: String = chars.by_ref().take(512).collect();
    if chars.next().is_some() {
        excerpt.push('…');
    }
    excerpt
}

fn field(index: usize, line: &content::Line<'_>, label: String) -> Field {
    let mut types: Vec<_> = content::parameters(line.parameters)
        .filter_map(|parameter| match parameter.split_once('=') {
            Some((name, value)) if name.eq_ignore_ascii_case("TYPE") => Some(value),
            None => Some(parameter),
            _ => None,
        })
        .flat_map(|value| value.trim_matches('"').split(','))
        .map(|value| value.trim_matches('"').to_ascii_lowercase())
        .collect();
    let pref = types.iter().any(|value| value == "pref") || line.param("PREF").is_some();
    types.retain(|value| value != "pref");
    let value = separator(&line.name).map_or_else(
        || vec![content::decoded(line.value)],
        |s| split_values(line.value, s),
    );
    Field {
        id: Some(index.to_string()),
        name: line.name.to_ascii_lowercase(),
        types,
        pref,
        label,
        value,
    }
}

fn fields(properties: &[content::Line<'_>]) -> Vec<Field> {
    let labels: HashMap<_, _> = properties
        .iter()
        .filter_map(|line| {
            if line.name != "X-ABLABEL" {
                return None;
            }
            let label = line
                .value
                .strip_prefix("_$!<")
                .and_then(|s| s.strip_suffix(">!$_"))
                .unwrap_or(line.value);
            Some((line.group?.to_ascii_lowercase(), content::decoded(label)))
        })
        .collect();
    properties
        .iter()
        .enumerate()
        .filter(|(_, line)| editable(&line.name))
        .map(|(index, line)| {
            let label = line
                .group
                .and_then(|group| labels.get(&group.to_ascii_lowercase()))
                .cloned()
                .unwrap_or_default();
            field(index, line, label)
        })
        .collect()
}

fn validate_text(value: &str, limit: usize) -> bool {
    value.len() <= limit
        && !value
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
}

fn replace_fields(lines: &mut Vec<String>, incoming: Vec<Field>, version4: bool) -> Result<()> {
    ensure!(incoming.len() <= 500, "Too many contact fields.");
    let properties = lines
        .iter()
        .map(|line| content::line(line))
        .collect::<Result<Vec<_>>>()?;
    let current: HashMap<_, _> = fields(&properties)
        .into_iter()
        .filter_map(|value| Some((value.id.as_ref()?.parse::<usize>().ok()?, value)))
        .collect();
    let mut groups: HashSet<_> = properties
        .iter()
        .filter_map(|line| line.group.map(str::to_ascii_lowercase))
        .collect();
    let mut changed = HashMap::new();
    let mut labels = HashMap::new();
    let mut added = Vec::new();
    for mut field in incoming {
        let name = field.name.to_ascii_uppercase();
        field.name = name.to_ascii_lowercase();
        ensure!(
            editable(&name)
                && name.len() <= 62
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && field.types.len() <= 10
                && field.types.iter().all(|t| t.len() <= 40
                    && t.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
                && validate_text(&field.label, 200)
                && field.value.len() <= 10
                && field.value.iter().all(|v| validate_text(v, 20_000)),
            "Invalid contact field."
        );
        let old_index = field
            .id
            .as_ref()
            .map(|index| index.parse::<usize>())
            .transpose()?;
        let old = match old_index {
            Some(index) => {
                let old = current
                    .get(&index)
                    .filter(|old| old.name == field.name)
                    .ok_or_else(|| {
                        anyhow::anyhow!("A contact field no longer matches the saved card.")
                    })?;
                ensure!(!changed.contains_key(&index), "Duplicate contact field ID.");
                Some((index, old, &properties[index]))
            }
            None => None,
        };
        let mut group = old.and_then(|(_, _, line)| line.group).map(str::to_owned);
        if !field.label.trim().is_empty() && group.is_none() {
            let name = (1..)
                .map(|id| format!("item{id}"))
                .find(|candidate| groups.insert(candidate.clone()))
                .expect("an unused contact property group");
            group = Some(name);
        }
        let value = encode_field(&name, &field.value);
        let blank = field.value.iter().all(|value| value.trim().is_empty());
        let replacement = if blank {
            None
        } else {
            Some(
                if let Some((index, old, _)) = old
                    && *old == field
                {
                    lines[index].clone()
                } else {
                    let mut descriptor = group
                        .as_ref()
                        .map_or_else(|| name.clone(), |group| format!("{group}.{name}"));
                    if let Some((_, _, original)) = old {
                        for parameter in content::parameters(original.parameters) {
                            if let Some((key, _)) = parameter.split_once('=')
                                && !key.eq_ignore_ascii_case("TYPE")
                                && !key.eq_ignore_ascii_case("PREF")
                            {
                                descriptor.push(';');
                                descriptor.push_str(parameter);
                            }
                        }
                    }
                    let mut types: Vec<_> = field
                        .types
                        .iter()
                        .filter(|value| !value.is_empty())
                        .map(|value| value.to_ascii_lowercase())
                        .collect();
                    if field.pref && !version4 {
                        types.push("pref".into());
                    }
                    if !types.is_empty() {
                        descriptor.push_str(&format!(";TYPE={}", types.join(",")));
                    }
                    if field.pref && version4 {
                        descriptor.push_str(";PREF=1");
                    }
                    format!("{descriptor}:{value}")
                },
            )
        };
        if let Some(group) = group
            && old.is_none_or(|(_, previous, _)| previous.label != field.label)
        {
            let key = group.to_ascii_lowercase();
            let label = field.label.trim();
            let line = (!label.is_empty() && !blank)
                .then(|| format!("{group}.X-ABLabel:{}", content::escape_text(label)));
            labels.insert(key, line);
        }
        match old_index {
            Some(index) => {
                changed.insert(index, replacement);
            }
            None => added.extend(replacement),
        }
    }
    let mut removed_groups = HashSet::new();
    let mut kept_groups = HashSet::new();
    let mut next = Vec::new();
    for (index, line) in properties.iter().enumerate() {
        if line.name == "END" {
            continue;
        }
        if line.name == "X-ABLABEL" {
            continue;
        }
        let output = changed
            .remove(&index)
            .unwrap_or_else(|| (!editable(&line.name)).then(|| lines[index].clone()));
        if let Some(group) = line.group {
            if output.is_some() {
                kept_groups.insert(group.to_ascii_lowercase());
            } else {
                removed_groups.insert(group.to_ascii_lowercase());
            }
        }
        next.extend(output);
    }
    for (index, line) in properties
        .iter()
        .enumerate()
        .filter(|(_, line)| line.name == "X-ABLABEL")
    {
        let group = line.group.map(str::to_ascii_lowercase);
        if let Some(group) = group
            && (labels.contains_key(&group)
                || removed_groups.contains(&group) && !kept_groups.contains(&group))
        {
            continue;
        }
        next.push(lines[index].clone());
    }
    next.extend(added);
    let mut new_labels: Vec<_> = labels.into_iter().collect();
    new_labels.sort_by(|(a, _), (b, _)| a.cmp(b));
    next.extend(new_labels.into_iter().filter_map(|(_, line)| line));
    next.push("END:VCARD".into());
    *lines = next;
    Ok(())
}

fn encode_field(name: &str, value: &[String]) -> String {
    if let Some(separator) = separator(name) {
        return value
            .iter()
            .map(|part| content::escape_text(part))
            .collect::<Vec<_>>()
            .join(&separator.to_string());
    }
    let first = value.first().map_or("", String::as_str);
    if matches!(name, "BDAY" | "ANNIVERSARY" | "X-ANNIVERSARY" | "DEATHDATE") {
        if let Some(yearless) = first.strip_prefix("--") {
            return format!("--{}", yearless.replace('-', ""));
        }
        if first.len() == 10 {
            return first.replace('-', "");
        }
    }
    if matches!(name, "EMAIL" | "TEL" | "URL" | "IMPP" | "CLOUD" | "GEO") {
        return first.replace(['\r', '\n'], "");
    }
    content::escape_text(first)
}

fn patch(raw: &str, changes: Changes) -> Result<String, ApiError> {
    let mut lines = content::unfold(raw).map_err(ApiError::internal)?;
    let version = lines
        .iter()
        .filter_map(|line| content::line(line).ok())
        .find(|line| line.name == "VERSION")
        .map(|line| line.value.to_owned())
        .ok_or_else(not_found)?;
    let version4 = version == "4.0";
    if let Some(fields) = changes.fields {
        replace_fields(&mut lines, fields, version4).map_err(|error| invalid(error.to_string()))?;
    }
    if let Some(photo) = changes.photo {
        let photo = photo
            .map(|value| {
                let (mime, payload) = inline_photo(&value)
                    .filter(|(mime, payload)| verify_photo(mime, payload, |_| {}).is_some())
                    .ok_or_else(|| invalid("Use an inline JPEG, PNG, GIF or WebP image."))?;
                Ok(if version4 {
                    format!("PHOTO;VALUE=uri:{value}")
                } else {
                    format!(
                        "PHOTO;ENCODING=b;TYPE={}:{payload}",
                        mime[6..].to_ascii_uppercase()
                    )
                })
            })
            .transpose()?;
        let end = lines.len() - 1;
        content::set_property(&mut lines, 1..end, "PHOTO", photo);
    }
    let properties = lines
        .iter()
        .map(|line| content::line(line))
        .collect::<Result<Vec<_>>>()
        .map_err(ApiError::internal)?;
    let current = properties
        .iter()
        .find(|line| line.name == "FN")
        .map(|line| content::decoded(line.value));
    let name = changes
        .display_name
        .as_deref()
        .map(str::trim)
        .or(current.as_deref())
        .unwrap_or_default();
    if !validate_text(name, 500) {
        return Err(invalid("Use a contact name of up to 500 bytes."));
    }
    let composed = if name.is_empty() {
        composed_name(&properties)
    } else {
        String::new()
    };
    let name = if name.is_empty() {
        composed.as_str()
    } else {
        name
    };
    if name.is_empty() {
        return Err(invalid(
            "Give the contact a name, company or email address.",
        ));
    }
    let existing_name = properties.iter().any(|line| line.name == "N");
    if current.as_deref() != Some(name) {
        let end = lines.len() - 1;
        content::set_property(
            &mut lines,
            1..end,
            "FN",
            Some(format!("FN:{}", content::escape_text(name))),
        );
    }
    if !version4 && !existing_name {
        let (given, family) = name.rsplit_once(' ').unwrap_or((name, ""));
        let end = lines.len() - 1;
        content::set_property(
            &mut lines,
            1..end,
            "N",
            Some(format!(
                "N:{};{};;;",
                content::escape_text(family),
                content::escape_text(given)
            )),
        );
    }
    let end = lines.len() - 1;
    content::set_property(
        &mut lines,
        1..end,
        "REV",
        Some(format!("REV:{}", super::calendar::now_stamp())),
    );
    Ok(content::serialize(&lines))
}

fn composed_name(properties: &[content::Line<'_>]) -> String {
    for name in ["N", "ORG", "EMAIL"] {
        let Some(line) = properties.iter().find(|line| line.name == name) else {
            continue;
        };
        let value = match name {
            "N" => {
                let parts = split_values(line.value, ';');
                [3, 1, 2, 0, 4]
                    .into_iter()
                    .filter_map(|index| parts.get(index).map(|part| part.trim()))
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            }
            "ORG" => split_values(line.value, ';')
                .into_iter()
                .next()
                .unwrap_or_default(),
            _ => content::decoded(line.value),
        };
        if !value.trim().is_empty() {
            return value.trim().to_owned();
        }
    }
    String::new()
}
