use axum::Json;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    api::{ApiError, Server},
    dav::{
        Kind, content, invalid, not_found,
        transport::{self, Dav, RemoteObject},
    },
};

use super::{
    CopyMatch, Target, check_status, confirm_copy, conflict, destination, existing, indeterminate,
    invalidate_reviewed, schedule_refresh, store_delete, store_put, upstream,
};

/// A request to copy or move a reviewed object to another collection.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DavTransferRequest {
    /// Local source object ID.
    #[schemars(range(min = 1))]
    id: i64,
    /// Reviewed strong ETag of the source object.
    #[schemars(length(max = 512))]
    etag: String,
    /// A different local collection of the same kind.
    #[schemars(range(min = 1))]
    destination_id: i64,
    /// Copy when true. Otherwise remove the source after confirming the destination.
    copy: bool,
}

/// The outcome of a copy or move.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DavTransferResult {
    /// Local ID of the source object.
    source_id: i64,
    /// Local ID of the destination collection.
    destination_id: i64,
    /// Whether the source and destination belong to different DAV services.
    across_services: bool,
    /// Overall outcome.
    state: DavTransferState,
    /// Outcome of the write to the destination.
    destination: DavTransferDestination,
    /// Outcome of the source removal for a move.
    source_removal: DavSourceRemoval,
}

/// The overall outcome of a copy or move.
///
/// - `complete`: the copy, or the copy and source removal of a move, succeeded.
/// - `rejected`: the destination provider refused the write. Nothing changed.
/// - `partial`: the destination is confirmed, but the source stays in place.
/// - `uncertain`: the server could not verify the destination write or the source removal.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum DavTransferState {
    Complete,
    Rejected,
    /// The destination is confirmed and the move left the source in place.
    Partial,
    /// The destination write or source removal could not be verified.
    Uncertain,
}

/// The outcome of the write to the destination collection.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "status", rename_all = "kebab-case")]
enum DavTransferDestination {
    /// The destination provider stored an exact copy.
    Confirmed {
        /// Local object ID once the confirmed representation is indexed.
        #[serde(rename = "objectId")]
        object_id: Option<i64>,
        /// ETag of the stored copy, when the provider supplied one.
        etag: Option<String>,
    },
    /// The destination provider refused the write.
    Rejected {
        /// HTTP status from the destination provider.
        #[serde(rename = "providerStatus")]
        provider_status: u16,
    },
    /// The server could not confirm the write. Refresh before retrying.
    Uncertain,
}

/// The outcome of the source removal.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "status", rename_all = "kebab-case")]
enum DavSourceRemoval {
    /// The request was a copy, so the source stays.
    NotRequested,
    /// The server did not try to remove the source. It could not confirm or index the destination copy.
    NotAttempted,
    /// The provider confirmed removal or reported the source already absent.
    Removed,
    /// The source provider refused the removal.
    Rejected {
        /// HTTP status from the source provider.
        #[serde(rename = "providerStatus")]
        provider_status: u16,
    },
    /// The server could not confirm the removal. Refresh before retrying.
    Uncertain,
}

pub(crate) async fn submit(
    server: &Server,
    user: i64,
    kind: Kind,
    input: DavTransferRequest,
) -> Result<DavTransferResult, ApiError> {
    if input.id < 1 || input.destination_id < 1 {
        return Err(invalid("Choose valid source and destination IDs."));
    }
    let reviewed = transport::strong_etag(&input.etag)
        .ok_or_else(|| invalid("Supply the source object's current strong ETag."))?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let source = existing(db, kind, input.id).await?;
    let target = destination(db, kind, Some(input.destination_id)).await?;
    if source.cached.collection_id == target.cached.collection_id {
        return Err(invalid("Choose a different destination collection."));
    }
    if source.cached.etag.as_deref() != Some(reviewed) {
        return Err(conflict(
            "The cached source changed. Refresh and review it again.",
        ));
    }

    let (source_dav, source_collection) = source.client(&server.store, user, kind)?;
    let (target_dav, target_collection) = target.client(&server.store, user, kind)?;
    let href = source.cached.object_url.as_deref().ok_or_else(not_found)?;
    let source_url = source_dav
        .object_url(&source_collection, href)
        .map_err(|_| upstream())?;
    let filename = source_url
        .path_segments()
        .and_then(Iterator::last)
        .ok_or_else(not_found)?;
    let target_url = target_dav
        .object_url(&target_collection, filename)
        .map_err(|_| upstream())?;

    let remote = RemoteObject {
        url: source_url.clone(),
        etag: Some(reviewed.to_owned()),
    };
    let (_, raw) = source_dav.fetch(&remote).await.map_err(|_| {
        conflict("The source DAV resource could not be verified. Refresh and try again.")
    })?;
    let expected = content::unfold(&raw).map_err(|_| upstream())?;
    content::project(kind, &raw).map_err(|_| upstream())?;

    let mut result = DavTransferResult {
        source_id: input.id,
        destination_id: input.destination_id,
        across_services: source.account.id != target.account.id,
        state: DavTransferState::Uncertain,
        destination: DavTransferDestination::Uncertain,
        source_removal: if input.copy {
            DavSourceRemoval::NotRequested
        } else {
            DavSourceRemoval::NotAttempted
        },
    };
    let response = match target_dav.put(&target_url, &raw, None).await {
        Ok(response) => response,
        Err(_) => {
            schedule_refresh(db, &target).await;
            return Ok(result);
        }
    };
    let status = response.status();
    if check_status(status, false).is_err() {
        if indeterminate(status) {
            schedule_refresh(db, &target).await;
        } else {
            result.state = DavTransferState::Rejected;
            result.destination = DavTransferDestination::Rejected {
                provider_status: status.as_u16(),
            };
        }
        return Ok(result);
    }
    let tag = transport::response_etag(&response).and_then(transport::strong_etag);
    let stored = match confirm_copy(
        &target_dav,
        kind,
        &target_url,
        tag,
        CopyMatch::Preserve(&expected),
    )
    .await
    {
        Ok(stored) => stored,
        Err(_) => {
            schedule_refresh(db, &target).await;
            return Ok(result);
        }
    };

    let etag = stored.etag.clone();
    let object_id = match store_put(db, kind, &target, None, &target_url, stored).await {
        Ok(Json(detail))
            if detail.object.etag == etag
                && content::unfold(&detail.raw).ok().as_ref() == Some(&expected) =>
        {
            Some(detail.object.id)
        }
        _ => {
            schedule_refresh(db, &target).await;
            None
        }
    };
    result.destination = DavTransferDestination::Confirmed { object_id, etag };
    if input.copy {
        result.state = DavTransferState::Complete;
        return Ok(result);
    }
    if object_id.is_none() {
        result.state = DavTransferState::Partial;
        return Ok(result);
    }

    result.source_removal = remove_source(db, &source, &source_dav, &source_url, reviewed).await;
    result.state = match result.source_removal {
        DavSourceRemoval::Removed => DavTransferState::Complete,
        DavSourceRemoval::Uncertain => DavTransferState::Uncertain,
        _ => DavTransferState::Partial,
    };
    Ok(result)
}

async fn remove_source(
    db: &SqlitePool,
    source: &Target,
    dav: &Dav,
    url: &Url,
    reviewed: &str,
) -> DavSourceRemoval {
    let status = match dav.delete(url, reviewed).await {
        Ok(response) => response.status(),
        Err(_) => {
            invalidate_reviewed(db, source, reviewed).await;
            return DavSourceRemoval::Uncertain;
        }
    };
    if check_status(status, true).is_ok() {
        if store_delete(db, source, reviewed).await.is_err() {
            schedule_refresh(db, source).await;
        }
        DavSourceRemoval::Removed
    } else if indeterminate(status) {
        invalidate_reviewed(db, source, reviewed).await;
        DavSourceRemoval::Uncertain
    } else {
        schedule_refresh(db, source).await;
        DavSourceRemoval::Rejected {
            provider_status: status.as_u16(),
        }
    }
}
