use crate::dav::{
    Kind,
    object_put::{self, DavObjectPutRequest, DavObjectPutResult},
};

use super::{Context, ToolError};

pub(super) async fn calendar(
    ctx: Context<'_>,
    input: DavObjectPutRequest,
) -> Result<DavObjectPutResult, ToolError> {
    Ok(object_put::submit(ctx.server, ctx.user, Kind::Caldav, input).await?)
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    input: DavObjectPutRequest,
) -> Result<DavObjectPutResult, ToolError> {
    Ok(object_put::submit(ctx.server, ctx.user, Kind::Carddav, input).await?)
}
