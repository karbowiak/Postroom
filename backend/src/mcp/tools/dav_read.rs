use std::time::Duration;

use crate::dav::{
    Kind,
    capabilities::read::{self, DavReadRequest, DavReadResult},
};

use super::{Context, ToolError};

async fn query(
    ctx: Context<'_>,
    input: DavReadRequest,
    kind: Kind,
) -> Result<DavReadResult, ToolError> {
    Ok(tokio::time::timeout(
        Duration::from_secs(30),
        read::query(&ctx.server.store, ctx.user, kind, input),
    )
    .await
    .map_err(|_| ToolError::Unavailable)??)
}

pub(super) async fn calendar(
    ctx: Context<'_>,
    input: DavReadRequest,
) -> Result<DavReadResult, ToolError> {
    query(ctx, input, Kind::Caldav).await
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    input: DavReadRequest,
) -> Result<DavReadResult, ToolError> {
    query(ctx, input, Kind::Carddav).await
}
