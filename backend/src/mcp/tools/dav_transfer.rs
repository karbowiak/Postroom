use crate::dav::{
    Kind,
    transfer::{self, DavTransferRequest, DavTransferResult},
};

use super::{Context, ToolError};

pub(super) async fn calendar(
    ctx: Context<'_>,
    input: DavTransferRequest,
) -> Result<DavTransferResult, ToolError> {
    Ok(transfer::submit(ctx.server, ctx.user, Kind::Caldav, input).await?)
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    input: DavTransferRequest,
) -> Result<DavTransferResult, ToolError> {
    Ok(transfer::submit(ctx.server, ctx.user, Kind::Carddav, input).await?)
}
