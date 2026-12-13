use schemars::JsonSchema;
use std::collections::BTreeSet;

use anyhow::{Context, Result, ensure};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind,
        capabilities::object_lock::{lock_identity, reviewed_lock_token},
        content, invalid, not_found,
        transport::{self, ObjectHttpStatus, RemoteObject},
    },
};

use super::{
    CopyMatch, Target, check_status, confirm_copy, destination, existing, indeterminate,
    schedule_refresh, store_put, unconfirmed_write, upstream,
};

pub(crate) const MAX_DOCUMENT_BYTES: usize = transport::MAX_OBJECT;

/// A complete iCalendar or vCard document to write to the provider.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DavObjectPutRequest {
    /// Whether to create a new object or replace a reviewed one.
    target: DavObjectPutTarget,
    /// One UTF-8 iCalendar or vCard document, up to 1 MiB.
    #[schemars(length(min = 1, max = 1048576))]
    data: String,
}

/// Where to write the document.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
enum DavObjectPutTarget {
    /// Create a new object in a collection.
    #[schemars(extend("maxProperties" = 2))]
    Create {
        /// Local writable calendar or address book ID.
        #[serde(rename = "collectionId")]
        #[schemars(range(min = 1))]
        collection_id: i64,
    },
    /// Replace a cached object. The document must keep the object's UID.
    #[schemars(extend("maxProperties" = 4))]
    Replace {
        /// Local object ID.
        #[schemars(range(min = 1))]
        id: i64,
        /// Reviewed strong ETag.
        #[schemars(length(max = 512))]
        etag: String,
        /// Opaque Postroom lease for this object if it is locked.
        #[schemars(length(max = 768))]
        lease: Option<String>,
    },
}

/// The outcome of a document write.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "state", rename_all = "lowercase")]
pub(crate) enum DavObjectPutResult {
    /// The provider stored the document, and the cache holds the confirmed version.
    Confirmed {
        /// Local ID of the calendar or address book.
        #[serde(rename = "collectionId")]
        collection_id: i64,
        /// Local object ID.
        id: i64,
        /// Strong ETag when the provider supplied one.
        etag: Option<String>,
    },
    /// The server or the provider refused the write. Nothing changed.
    Rejected {
        /// Reason for the refusal.
        reason: PutRejection,
        /// HTTP status from the provider, when it answered.
        #[serde(rename = "providerStatus")]
        provider_status: Option<u16>,
    },
    /// The provider may have written the document. Refresh before retrying.
    Uncertain {
        /// Local ID of the calendar or address book.
        #[serde(rename = "collectionId")]
        collection_id: i64,
        /// Local object ID when replacing a known object.
        id: Option<i64>,
    },
}

/// The reason a document write was refused.
///
/// - `stale`: the reviewed ETag or lease no longer matches. Refresh and review again.
/// - `collision`: an object with the same name already exists in the collection.
/// - `provider-rejected`: the provider refused the document.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PutRejection {
    Stale,
    Collision,
    ProviderRejected,
}

pub(crate) async fn submit(
    server: &Server,
    user: i64,
    kind: Kind,
    request: DavObjectPutRequest,
) -> Result<DavObjectPutResult, ApiError> {
    let DavObjectPutRequest { target, data } = request;
    if data.len() > MAX_DOCUMENT_BYTES {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "The DAV object exceeds 1 MiB.".into(),
        ));
    }
    let lines = content::unfold(&data).map_err(|_| invalid_document())?;
    let uid = validate_document(kind, &data, &lines).map_err(|_| invalid_document())?;

    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let (target, reviewed, href, lease) = match target {
        DavObjectPutTarget::Create { collection_id } => {
            let target = destination(db, kind, Some(collection_id)).await?;
            let extension = match kind {
                Kind::Caldav => "ics",
                Kind::Carddav => "vcf",
            };
            (
                target,
                None,
                format!("{}.{extension}", Uuid::new_v4()),
                None,
            )
        }
        DavObjectPutTarget::Replace { id, etag, lease } => {
            if id < 1 || transport::strong_etag(&etag).is_none() {
                return Err(invalid(
                    "Supply a local object ID and its reviewed strong ETag.",
                ));
            }
            let target = existing(db, kind, id).await?;
            if target.cached.etag.as_deref() != Some(&etag) {
                return Ok(rejected(PutRejection::Stale, None));
            }
            let previous = target.cached.raw.as_deref().ok_or_else(not_found)?;
            require_uid(kind, previous, &uid)?;
            let href = target.cached.object_url.clone().ok_or_else(not_found)?;
            (target, Some(etag), href, lease)
        }
    };
    let reviewed = reviewed.as_deref();
    let (dav, collection) = target.client(&server.store, user, kind)?;
    let url = dav.object_url(&collection, &href).map_err(|_| upstream())?;
    let lock = if let Some(lease) = lease {
        let id = target.cached.object_id.ok_or_else(not_found)?;
        let identity = lock_identity(
            kind,
            id,
            target.account.id,
            target.cached.collection_id,
            &url,
            target.account.secret.as_deref().unwrap_or_default(),
        )
        .map_err(ApiError::internal)?;
        let Some(token) = reviewed_lock_token(server, user, identity, &lease)? else {
            return Ok(rejected(PutRejection::Stale, None));
        };
        Some(token)
    } else {
        None
    };
    if let Some(tag) = reviewed {
        let remote = RemoteObject {
            url: url.clone(),
            etag: Some(tag.to_owned()),
        };
        match dav.fetch(&remote).await {
            Ok((_, previous)) => require_uid(kind, &previous, &uid)?,
            Err(error) => {
                let status = error
                    .downcast_ref::<ObjectHttpStatus>()
                    .map(|error| error.0);
                if status.is_some_and(stale_status) {
                    schedule_refresh(db, &target).await;
                    return Ok(rejected(PutRejection::Stale, status));
                }
                return Err(upstream());
            }
        }
    }

    let response = match dav
        .put_with_lock(&url, &data, reviewed, lock.as_deref())
        .await
    {
        Ok(response) => response,
        Err(_) => return Ok(uncertain(db, &target, reviewed).await),
    };
    let status = response.status();
    if check_status(status, false).is_err() {
        return if indeterminate(status) {
            Ok(uncertain(db, &target, reviewed).await)
        } else if reviewed.is_some() && stale_status(status) {
            schedule_refresh(db, &target).await;
            Ok(rejected(PutRejection::Stale, Some(status)))
        } else if reviewed.is_none() && status == StatusCode::PRECONDITION_FAILED {
            Ok(rejected(PutRejection::Collision, Some(status)))
        } else {
            Ok(rejected(PutRejection::ProviderRejected, Some(status)))
        };
    }

    let tag = transport::response_etag(&response).and_then(transport::strong_etag);
    let Ok(stored) = confirm_copy(&dav, kind, &url, tag, CopyMatch::Preserve(&lines)).await else {
        return Ok(uncertain(db, &target, reviewed).await);
    };
    let etag = stored.etag.clone();
    if let Ok(Json(detail)) = store_put(db, kind, &target, reviewed, &url, stored).await
        && detail.object.etag == etag
        && content::unfold(&detail.raw).ok().as_ref() == Some(&lines)
    {
        return Ok(DavObjectPutResult::Confirmed {
            collection_id: target.cached.collection_id,
            id: detail.object.id,
            etag: etag.filter(|tag| transport::strong_etag(tag).is_some()),
        });
    }
    Ok(uncertain(db, &target, reviewed).await)
}

fn stale_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::PRECONDITION_FAILED
    )
}

fn rejected(reason: PutRejection, status: Option<StatusCode>) -> DavObjectPutResult {
    DavObjectPutResult::Rejected {
        reason,
        provider_status: status.map(|value| value.as_u16()),
    }
}

async fn uncertain(db: &SqlitePool, target: &Target, reviewed: Option<&str>) -> DavObjectPutResult {
    unconfirmed_write(db, target, reviewed).await;
    DavObjectPutResult::Uncertain {
        collection_id: target.cached.collection_id,
        id: target.cached.object_id,
    }
}

fn invalid_document() -> ApiError {
    invalid("Supply one supported DAV document without a scheduling request.")
}

fn require_uid(kind: Kind, raw: &str, expected: &str) -> Result<(), ApiError> {
    let verified = content::unfold(raw)
        .and_then(|lines| object_uid(kind, &lines))
        .is_ok_and(|uid| uid == expected);
    if !verified {
        return Err(invalid("Preserve the existing DAV object's UID."));
    }
    Ok(())
}

fn calendar_item(component: &str) -> bool {
    matches!(component, "VEVENT" | "VTODO" | "VJOURNAL")
}

fn object_uid(kind: Kind, lines: &[String]) -> Result<String> {
    let mut uid = None::<String>;
    let mut seen_in_item = false;
    let mut stack = Vec::<String>::new();
    let root = match kind {
        Kind::Caldav => "VCALENDAR",
        Kind::Carddav => "VCARD",
    };
    let mut at_root = true;
    for raw in lines {
        let property = content::line(raw)?;
        if at_root {
            ensure!(
                property.name == "BEGIN" && property.value.eq_ignore_ascii_case(root),
                "unexpected DAV root component"
            );
            at_root = false;
        } else {
            ensure!(!stack.is_empty(), "trailing DAV content");
        }
        match property.name.as_str() {
            "BEGIN" => {
                ensure!(
                    property.group.is_none() && property.parameters.is_empty(),
                    "invalid DAV component marker"
                );
                stack.push(property.value.to_ascii_uppercase());
            }
            "END" => {
                let component = stack.pop().context("missing DAV component")?;
                ensure!(
                    property.group.is_none()
                        && property.parameters.is_empty()
                        && property.value.eq_ignore_ascii_case(&component),
                    "invalid DAV component end"
                );
                if kind == Kind::Caldav && stack.len() == 1 && calendar_item(&component) {
                    ensure!(seen_in_item, "missing calendar UID");
                    seen_in_item = false;
                }
            }
            "UID"
                if matches!(kind, Kind::Carddav) && stack.as_slice() == ["VCARD"]
                    || matches!(kind, Kind::Caldav)
                        && stack.len() == 2
                        && calendar_item(&stack[1]) =>
            {
                let value = content::decoded(property.value);
                ensure!(
                    property.group.is_none()
                        && !seen_in_item
                        && !value.trim().is_empty()
                        && !value.chars().any(char::is_control),
                    "invalid DAV UID"
                );
                ensure!(
                    uid.as_ref().is_none_or(|uid| uid == &value),
                    "multiple DAV UIDs"
                );
                uid = Some(value);
                seen_in_item = true;
            }
            _ => {}
        }
    }
    ensure!(stack.is_empty(), "unclosed DAV component");
    uid.context("missing DAV UID")
}

fn validate_document(kind: Kind, raw: &str, lines: &[String]) -> Result<String> {
    ensure!(
        raw.bytes().enumerate().all(|(index, byte)| match byte {
            b'\r' => raw.as_bytes().get(index + 1) == Some(&b'\n'),
            b'\n' | b'\t' => true,
            _ => byte >= b' ' && byte != 0x7f,
        }),
        "invalid DAV control character"
    );
    content::project(kind, raw)?;
    if kind == Kind::Caldav {
        validate_calendar(lines)?;
    } else {
        let properties = lines
            .iter()
            .map(|line| content::line(line))
            .collect::<Result<Vec<_>>>()?;
        let mut versions = properties.iter().filter(|line| line.name == "VERSION");
        ensure!(
            versions
                .next()
                .is_some_and(|line| matches!(line.value, "3.0" | "4.0"))
                && versions.next().is_none()
                && properties
                    .iter()
                    .any(|line| line.name == "FN" && !line.value.trim().is_empty()),
            "vCard requires one supported VERSION and a formatted name"
        );
    }
    object_uid(kind, lines)
}

fn validate_calendar(lines: &[String]) -> Result<()> {
    let mut stack = Vec::<String>::new();
    let mut series_kind = None::<String>;
    let mut recurrence_ids = BTreeSet::new();
    let mut recurrence = None;
    let mut version_seen = false;
    let mut alarm_action = false;
    for raw in lines {
        let property = content::line(raw)?;
        ensure!(
            property.group.is_none()
                && property.name != "METHOD"
                && content::parameters(property.parameters).all(|parameter| {
                    parameter.split_once('=').is_some_and(|(name, value)| {
                        !name.is_empty()
                            && !value.is_empty()
                            && name
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                            && !name.eq_ignore_ascii_case("SCHEDULE-FORCE-SEND")
                    })
                }),
            "calendar scheduling requests are unsupported"
        );
        match property.name.as_str() {
            "BEGIN" => {
                let name = property.value.to_ascii_uppercase();
                let parent = stack.last().map(String::as_str);
                ensure!(property.parameters.is_empty(), "invalid component marker");
                match (parent, name.as_str()) {
                    (None, "VCALENDAR")
                    | (Some("VCALENDAR"), "VTIMEZONE")
                    | (Some("VTIMEZONE"), "STANDARD" | "DAYLIGHT")
                    | (Some("VEVENT" | "VTODO"), "VALARM") => {}
                    (Some("VCALENDAR"), _) if calendar_item(&name) => {
                        ensure!(
                            series_kind.as_ref().is_none_or(|kind| kind == &name),
                            "calendar components must have the same kind"
                        );
                        series_kind = Some(name.clone());
                    }
                    _ => anyhow::bail!("unsupported calendar component"),
                }
                stack.push(name);
            }
            "END" => {
                ensure!(property.parameters.is_empty(), "invalid component marker");
                let name = stack.pop().context("missing calendar component")?;
                if name == "VALARM" {
                    ensure!(alarm_action, "missing alarm action");
                    alarm_action = false;
                }
                if calendar_item(&name) {
                    ensure!(
                        recurrence_ids.insert(recurrence.take()),
                        "calendar contains duplicate series parts"
                    );
                }
            }
            "VERSION" if stack.len() == 1 => {
                ensure!(
                    !version_seen && property.value == "2.0",
                    "invalid calendar version"
                );
                version_seen = true;
            }
            "RECURRENCE-ID" if stack.len() == 2 && calendar_item(&stack[1]) => {
                ensure!(
                    recurrence.is_none() && !property.value.trim().is_empty(),
                    "invalid recurrence ID"
                );
                recurrence = Some((property.parameters, property.value));
            }
            "ACTION" if stack.last().is_some_and(|name| name == "VALARM") => {
                ensure!(
                    !alarm_action
                        && ["DISPLAY", "AUDIO"]
                            .iter()
                            .any(|action| property.value.trim().eq_ignore_ascii_case(action)),
                    "unsupported alarm action"
                );
                alarm_action = true;
            }
            _ => {}
        }
    }
    ensure!(
        version_seen && series_kind.is_some(),
        "missing calendar series"
    );
    Ok(())
}
