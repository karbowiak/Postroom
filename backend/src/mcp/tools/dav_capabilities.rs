use axum::http::StatusCode;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::dav::{
    Kind,
    capabilities::{self, DavCapabilities},
};

use super::{Context, ToolError};

/// Service or collection to probe. Supply serviceId when several services match.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct DavCapabilityArgs {
    /// Local CalDAV or CardDAV service ID, as appropriate for the tool.
    #[schemars(range(min = 1))]
    service_id: Option<i64>,
    /// Discovered collection ID. Its service must match any supplied serviceId.
    #[schemars(range(min = 1))]
    collection_id: Option<i64>,
}

async fn probe(
    ctx: Context<'_>,
    args: DavCapabilityArgs,
    kind: Kind,
) -> Result<DavCapabilities, ToolError> {
    capabilities::probe(&ctx.server.store, ctx.user, kind, args.service_id, args.collection_id)
        .await.map_err(|error| match error.0 {
            StatusCode::CONFLICT => ToolError::Invalid(
                "Choose a service ID when several services match, or a discovered collection when a service has several homes.",
            ),
            StatusCode::BAD_REQUEST => ToolError::Invalid("Use positive service and collection IDs."),
            _ => error.into(),
        })
}

pub(super) async fn calendar(
    ctx: Context<'_>,
    args: DavCapabilityArgs,
) -> Result<DavCapabilities, ToolError> {
    probe(ctx, args, Kind::Caldav).await
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    args: DavCapabilityArgs,
) -> Result<DavCapabilities, ToolError> {
    probe(ctx, args, Kind::Carddav).await
}
