use crate::dav::capabilities::write::{
    self, CalendarCollectionWrite, ContactsCollectionWrite, DavCollectionWriteResult,
};

use super::{Context, ToolError};

pub(super) async fn calendar(
    ctx: Context<'_>,
    input: CalendarCollectionWrite,
) -> Result<DavCollectionWriteResult, ToolError> {
    Ok(write::calendar(ctx.server, ctx.user, input).await?)
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    input: ContactsCollectionWrite,
) -> Result<DavCollectionWriteResult, ToolError> {
    Ok(write::contacts(ctx.server, ctx.user, input).await?)
}
