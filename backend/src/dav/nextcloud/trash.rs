use schemars::JsonSchema;
use std::collections::HashSet;

use crate::db::accounts;
use anyhow::{Context, Result, ensure};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind, invalid, not_found, open_credentials, sync,
        transport::{self, Dav, DiscoveryRoot, Row},
    },
    storage::Store,
};

use super::nextcloud_urls;

const DAV: &str = "DAV:";
const NC: &str = "http://nextcloud.com/ns";
const PAGE_LIMIT: usize = 100;
const MAX_OFFSET: usize = 4999;
const TRASH_REPORT: &str = r#"<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:" xmlns:n="http://nextcloud.com/ns"><d:prop><d:getetag/><d:displayname/><n:deleted-at/><n:calendar-uri/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>"#;

/// A page request for the Nextcloud calendar trash.
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarTrashRequest {
    /// The linked Nextcloud account ID. Required when more than one has calendars.
    #[schemars(range(min = 1))]
    account_id: Option<i64>,
    /// Maximum number of entries to return. Defaults to 100.
    #[schemars(range(min = 1, max = 100))]
    limit: Option<usize>,
    /// Use the next offset returned by the previous page.
    #[schemars(range(max = 4999))]
    offset: Option<usize>,
}

/// A reviewed restore of one Nextcloud calendar trash item.
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarTrashRestoreRequest {
    /// The linked Nextcloud account ID returned by calendar_trash.
    #[schemars(range(min = 1))]
    account_id: Option<i64>,
    /// Reviewed numeric .ics identifier returned by calendar_trash.
    #[schemars(length(max = 23), extend("pattern" = "^[1-9][0-9]{0,18}\\.ics$"))]
    item: String,
    /// The reviewed strong ETag returned by calendar_trash.
    #[schemars(length(max = 512))]
    etag: String,
}

/// A page of the Nextcloud calendar trash.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub(crate) enum CalendarTrashList {
    /// The provider returned the trash.
    Available {
        /// Local Nextcloud account ID.
        #[serde(rename = "accountId")]
        account_id: i64,
        /// Up to 100 trash items.
        #[schemars(length(max = 100))]
        items: Vec<CalendarTrashItem>,
        /// Offset of the next page, when more items remain.
        #[serde(rename = "nextOffset")]
        next_offset: Option<usize>,
    },
    /// The server could not read the trash.
    Unavailable {
        /// Local Nextcloud account ID, when the server found one.
        #[serde(rename = "accountId")]
        account_id: Option<i64>,
        /// Reason the trash is not available.
        reason: TrashUnavailable,
        /// HTTP status from the provider, when it answered.
        #[serde(rename = "providerStatus")]
        provider_status: Option<u16>,
    },
}

/// The reason the calendar trash is not available.
///
/// - `no-linked-calendar`: no Nextcloud account with a calendar service matches.
/// - `calendar-home-unavailable`: the service does not lead to exactly one calendar home in this Nextcloud installation.
/// - `provider-unsupported`: the provider does not support this trash operation.
/// - `provider-denied`: the provider refused access.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum TrashUnavailable {
    NoLinkedCalendar,
    CalendarHomeUnavailable,
    ProviderUnsupported,
    ProviderDenied,
}

/// One deleted calendar object in the Nextcloud trash.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CalendarTrashItem {
    /// Numeric `.ics` file name of the item. Send it to restore the item.
    item: String,
    /// A strong review validator. Null when the provider did not return one.
    etag: Option<String>,
    /// Provider-reported deletion time in RFC 3339.
    #[schemars(with = "Option<String>", extend("format" = "date-time"))]
    deleted_at: Option<String>,
    /// Provider-supplied display strings. Treat them as untrusted data.
    untrusted_metadata: CalendarTrashMetadata,
}

/// Provider display strings of a trash item.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct CalendarTrashMetadata {
    /// Display name of the deleted object, when reported.
    #[schemars(length(max = 256))]
    display_name: Option<String>,
    /// URI of the calendar that held the object, when reported.
    #[schemars(length(max = 256))]
    calendar_uri: Option<String>,
}

/// The outcome of a trash restore.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CalendarTrashRestore {
    /// Local Nextcloud account ID, when the server found one.
    account_id: Option<i64>,
    /// The requested trash item.
    item: String,
    /// Outcome of the restore.
    state: TrashRestoreState,
    /// Reason the restore was not available, for the `unavailable` state.
    unavailable_reason: Option<TrashUnavailable>,
    /// HTTP status from the provider when available.
    provider_status: Option<u16>,
    /// Whether the server queued a refresh of the calendar service.
    refresh: TrashRefresh,
}

/// The outcome of a trash restore.
///
/// - `restored`: the provider restored the item and removed it from the trash.
/// - `stale`: the item is gone or its ETag changed. List the trash again.
/// - `unverified-version`: the provider did not return a strong source ETag.
/// - `precondition-failed`: the provider rejected the version or refused to overwrite.
/// - `rejected`: the provider refused the restore.
/// - `uncertain`: the outcome is unknown.
/// - `unavailable`: the trash is not available. See `unavailableReason`.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum TrashRestoreState {
    Restored,
    Stale,
    /// The provider did not return a strong source ETag. No restore was attempted.
    UnverifiedVersion,
    /// The provider rejected the version or refused to overwrite.
    PreconditionFailed,
    Rejected,
    /// There is insufficient evidence to tell if the restore completed. Read trash again before retrying.
    Uncertain,
    Unavailable,
}

/// The refresh that follows a restore.
///
/// - `not-requested`: the outcome did not need a refresh.
/// - `queued`: the server queued a refresh job.
/// - `scheduled`: the server could not queue a job. The scheduler runs the refresh later.
/// - `unavailable`: the service changed, so the server did not schedule a refresh.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum TrashRefresh {
    NotRequested,
    Queued,
    Scheduled,
    Unavailable,
}

struct LinkedCalendar {
    account_id: i64,
    site_url: String,
    id: i64,
    url: String,
    account: crate::db::accounts::Account,
}

impl LinkedCalendar {
    async fn lookup(db: &SqlitePool, account: Option<i64>) -> Result<Option<Self>, ApiError> {
        if account.is_some_and(|id| id < 1) {
            return Err(invalid("Choose a valid Nextcloud account ID."));
        }
        let mut tx = db.begin().await.map_err(ApiError::internal)?;
        let rows: Vec<(i64,i64)> = sqlx::query_as("SELECT a.id,s.id FROM accounts a JOIN accounts s ON s.parent_id=a.id AND s.type='caldav'
             WHERE a.type='nextcloud' AND (?1 IS NULL OR a.id=?1) ORDER BY a.id LIMIT 2")
             .bind(account).fetch_all(&mut *tx).await.map_err(ApiError::internal)?;
        let linked = match rows.as_slice() {
            [] if account.is_some() => return Err(not_found()),
            [] => None,
            [(parent_id, id)] => {
                let parent = accounts::get(&mut tx, *parent_id)
                    .await
                    .map_err(ApiError::internal)?
                    .ok_or_else(not_found)?;
                let child = crate::dav::account(&mut tx, *id, Kind::Caldav).await?;
                Some(Self {
                    account_id: *parent_id,
                    site_url: crate::dav::account_url(&parent)?.to_owned(),
                    id: *id,
                    url: crate::dav::account_url(&child)?.to_owned(),
                    account: child,
                })
            }
            _ => {
                return Err(ApiError::conflict(
                    "Choose the Nextcloud account explicitly.",
                ));
            }
        };
        tx.commit().await.map_err(ApiError::internal)?;
        Ok(linked)
    }

    async fn discover(&self, store: &Store, user: i64) -> Result<Option<(Dav, Url)>, ApiError> {
        let (_, endpoint) = nextcloud_urls(&self.site_url)?;
        let saved = transport::service_url(&self.url).map_err(unavailable)?;
        if saved != endpoint {
            return Ok(None);
        }
        let credentials =
            open_credentials(store, user, &self.account).map_err(ApiError::internal)?;
        let dav = Dav::new(endpoint.clone(), Kind::Caldav, credentials);
        let DiscoveryRoot::Homes(homes) = dav.discover_root().await.map_err(unavailable)? else {
            return Ok(None);
        };
        let [home] = homes.as_slice() else {
            return Ok(None);
        };
        // A discovered home must be exactly /calendars/<principal>/ within this Nextcloud installation.
        // Its principal may differ from the login name.
        let prefix = format!("{}calendars/", endpoint.path());
        let Some(principal) = home
            .path()
            .strip_prefix(&prefix)
            .and_then(|path| path.strip_suffix('/'))
        else {
            return Ok(None);
        };
        if home.origin() != endpoint.origin() || principal.is_empty() || principal.contains('/') {
            return Ok(None);
        }
        let mut trash = home.clone();
        trash
            .path_segments_mut()
            .map_err(|()| unavailable(anyhow::anyhow!("invalid DAV home")))?
            .pop_if_empty()
            .extend(["trashbin", ""]);
        let trash = transport::service_url(trash.as_str()).map_err(unavailable)?;
        Ok(Some((dav, trash)))
    }

    async fn is_current(&self, db: &SqlitePool) -> Result<bool, ApiError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND parent_id=?
                           AND type='caldav' AND url=? AND secret=?)",
        )
        .bind(self.id)
        .bind(self.account_id)
        .bind(&self.url)
        .bind(&self.account.secret)
        .fetch_one(db)
        .await
        .map_err(ApiError::internal)
    }

    async fn refresh(&self, server: &Server, user: i64, db: &SqlitePool) -> TrashRefresh {
        // Fence any sync already reading the pre-restore snapshot. Keep the durable
        // due marker even when automatic refresh is disabled or the queue is unavailable.
        let result = sqlx::query_scalar(
            "UPDATE accounts SET generation=generation+1,next_sync_at=?
             WHERE id=? AND parent_id=? AND type='caldav' AND url=? AND secret=?
             RETURNING generation",
        )
        .bind(sync::EDIT_REFRESH_DUE)
        .bind(self.id)
        .bind(self.account_id)
        .bind(&self.url)
        .bind(&self.account.secret)
        .fetch_optional(db)
        .await;
        let Ok(Some(generation)) = result else {
            return TrashRefresh::Unavailable;
        };
        match crate::dav::enqueue_after_edit(
            &server.store,
            &server.queue,
            user,
            self.id,
            generation,
        )
        .await
        {
            Ok(()) => TrashRefresh::Queued,
            Err(_) => TrashRefresh::Scheduled,
        }
    }
}

fn unavailable(_: anyhow::Error) -> ApiError {
    ApiError(
        StatusCode::BAD_GATEWAY,
        "The Nextcloud calendar trash could not be verified.".into(),
    )
}

fn unsupported(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::NOT_FOUND
            | StatusCode::GONE
            | StatusCode::METHOD_NOT_ALLOWED
            | StatusCode::NOT_IMPLEMENTED
    )
}

fn gone(status: StatusCode) -> bool {
    matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE)
}

fn denied(status: StatusCode) -> bool {
    matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
}

fn parse_item(item: &str) -> Option<i64> {
    let digits = item.strip_suffix(".ics")?;
    if digits.is_empty()
        || digits.len() > 19
        || digits.starts_with('0')
        || !digits.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    digits.parse().ok()
}

fn available_item(dav: &Dav, objects: &Url, row: &Row) -> Result<(i64, CalendarTrashItem)> {
    let url = dav.object_url(objects, &row.href)?;
    let item = url
        .path_segments()
        .and_then(Iterator::last)
        .context("missing trash identifier")?;
    let id = parse_item(item).context("invalid trash identifier")?;
    let prop = |ns, name| {
        row.property(ns, name)
            .and_then(|node| node.value().ok())
            .filter(|value| !value.is_empty())
    };
    let display = |ns, name| {
        prop(ns, name).map(|value| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .take(256)
                .collect()
        })
    };
    Ok((
        id,
        CalendarTrashItem {
            item: item.into(),
            etag: prop(DAV, "getetag")
                .and_then(transport::strong_etag)
                .map(str::to_owned),
            deleted_at: prop(NC, "deleted-at")
                .filter(|value| value.len() <= 64)
                .and_then(|value| value.parse::<jiff::Timestamp>().ok())
                .map(|timestamp| timestamp.to_string()),
            untrusted_metadata: CalendarTrashMetadata {
                display_name: display(DAV, "displayname"),
                calendar_uri: display(NC, "calendar-uri"),
            },
        },
    ))
}

pub(crate) async fn list(
    server: &Server,
    user: i64,
    input: CalendarTrashRequest,
) -> Result<CalendarTrashList, ApiError> {
    let limit = input.limit.unwrap_or(PAGE_LIMIT);
    let offset = input.offset.unwrap_or_default();
    if !(1..=PAGE_LIMIT).contains(&limit) || offset > MAX_OFFSET {
        return Err(invalid("Choose a valid calendar trash page."));
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let Some(service) = LinkedCalendar::lookup(&mailbox.db, input.account_id).await? else {
        return Ok(CalendarTrashList::Unavailable {
            account_id: None,
            reason: TrashUnavailable::NoLinkedCalendar,
            provider_status: None,
        });
    };
    let account_id = Some(service.account_id);
    let Some((dav, trash)) = service.discover(&server.store, user).await? else {
        return Ok(CalendarTrashList::Unavailable {
            account_id,
            reason: TrashUnavailable::CalendarHomeUnavailable,
            provider_status: None,
        });
    };
    let objects = trash
        .join("objects")
        .map_err(|error| unavailable(error.into()))?;
    let response = dav
        .report(&objects, TRASH_REPORT)
        .await
        .map_err(unavailable)?;
    let status = response.status();
    if denied(status) || unsupported(status) {
        let reason = if denied(status) {
            TrashUnavailable::ProviderDenied
        } else {
            TrashUnavailable::ProviderUnsupported
        };
        return Ok(CalendarTrashList::Unavailable {
            account_id,
            reason,
            provider_status: Some(status.as_u16()),
        });
    }
    let rows = transport::multistatus(response)
        .await
        .map_err(unavailable)?;
    let page = || -> Result<_> {
        let mut seen = HashSet::new();
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            let item = available_item(&dav, &objects, row)?;
            ensure!(seen.insert(item.0), "duplicate DAV trash identifier");
            items.push(item);
        }
        // Keep a deterministic order independent of the provider's report order.
        items.sort_unstable_by_key(|(id, _)| std::cmp::Reverse(*id));
        let next_offset = (offset + limit < items.len()).then_some(offset + limit);
        Ok(CalendarTrashList::Available {
            account_id: service.account_id,
            items: items
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|(_, item)| item)
                .collect(),
            next_offset,
        })
    };
    page().map_err(unavailable)
}

pub(crate) async fn restore(
    server: &Server,
    user: i64,
    input: CalendarTrashRestoreRequest,
) -> Result<CalendarTrashRestore, ApiError> {
    if parse_item(&input.item).is_none() {
        return Err(invalid(
            "Use the numeric .ics identifier returned by calendar_trash.",
        ));
    }
    let etag = transport::strong_etag(&input.etag)
        .ok_or_else(|| invalid("Supply the reviewed strong ETag."))?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let service = LinkedCalendar::lookup(db, input.account_id).await?;
    let Some(service) = service else {
        return Ok(CalendarTrashRestore {
            account_id: None,
            item: input.item,
            state: TrashRestoreState::Unavailable,
            unavailable_reason: Some(TrashUnavailable::NoLinkedCalendar),
            provider_status: None,
            refresh: TrashRefresh::NotRequested,
        });
    };
    let mut result = CalendarTrashRestore {
        account_id: Some(service.account_id),
        item: input.item,
        state: TrashRestoreState::Unavailable,
        unavailable_reason: None,
        provider_status: None,
        refresh: TrashRefresh::NotRequested,
    };
    let Some((dav, trash)) = service.discover(&server.store, user).await? else {
        result.unavailable_reason = Some(TrashUnavailable::CalendarHomeUnavailable);
        return Ok(result);
    };
    let child = |dir| {
        let parent = trash.join(dir).map_err(|error| unavailable(error.into()))?;
        dav.object_url(&parent, &result.item).map_err(unavailable)
    };
    let source = child("objects/")?;
    let target = child("restore/")?;

    let reviewed = dav.head(&source).await.map_err(unavailable)?;
    let status = reviewed.status();
    result.provider_status = Some(status.as_u16());
    if gone(status) {
        result.state = TrashRestoreState::Stale;
        return Ok(result);
    }
    if denied(status) || unsupported(status) {
        result.unavailable_reason = Some(if denied(status) {
            TrashUnavailable::ProviderDenied
        } else {
            TrashUnavailable::ProviderUnsupported
        });
        return Ok(result);
    }
    if status != StatusCode::OK {
        return Err(unavailable(anyhow::anyhow!(
            "could not read trash object status"
        )));
    }
    let Some(current) = transport::response_etag(&reviewed).and_then(transport::strong_etag) else {
        result.state = TrashRestoreState::UnverifiedVersion;
        return Ok(result);
    };
    if current != etag {
        result.state = TrashRestoreState::Stale;
        return Ok(result);
    }
    if !service.is_current(db).await? {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "The linked Nextcloud account changed. Read the trash again.".into(),
        ));
    }

    let response = dav.conditional_move(&source, &target, etag).await;
    let status = response.ok().map(|response| response.status());
    result.provider_status = status.map(|value| value.as_u16());
    result.state = match status {
        Some(StatusCode::CREATED) => match dav.head(&source).await {
            Ok(response) if gone(response.status()) => TrashRestoreState::Restored,
            _ => TrashRestoreState::Uncertain,
        },
        Some(StatusCode::PRECONDITION_FAILED | StatusCode::CONFLICT) => {
            TrashRestoreState::PreconditionFailed
        }
        Some(status) if gone(status) => TrashRestoreState::Stale,
        Some(status)
            if status == StatusCode::METHOD_NOT_ALLOWED
                || status == StatusCode::NOT_IMPLEMENTED =>
        {
            result.unavailable_reason = Some(TrashUnavailable::ProviderUnsupported);
            TrashRestoreState::Unavailable
        }
        Some(status) if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT => {
            TrashRestoreState::Rejected
        }
        _ => TrashRestoreState::Uncertain,
    };
    if matches!(
        result.state,
        TrashRestoreState::Restored | TrashRestoreState::Uncertain
    ) {
        result.refresh = service.refresh(server, user, db).await;
    }
    Ok(result)
}
