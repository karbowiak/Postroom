use crate::dav::{
    Kind,
    capabilities::access::{
        self, CalendarAccessUpdate, CollectionAccess, CollectionAccessRequest,
        CollectionAccessUpdate, ContactsAccessUpdate,
    },
};

use super::{Context, ToolError};

pub(super) async fn calendar(
    ctx: Context<'_>,
    input: CollectionAccessRequest,
) -> Result<CollectionAccess, ToolError> {
    Ok(access::read(ctx.server, ctx.user, Kind::Caldav, input).await?)
}

pub(super) async fn contacts(
    ctx: Context<'_>,
    input: CollectionAccessRequest,
) -> Result<CollectionAccess, ToolError> {
    Ok(access::read(ctx.server, ctx.user, Kind::Carddav, input).await?)
}

pub(super) async fn update_calendar(
    ctx: Context<'_>,
    input: CalendarAccessUpdate,
) -> Result<CollectionAccessUpdate, ToolError> {
    Ok(access::update_calendar(ctx.server, ctx.user, input).await?)
}

pub(super) async fn update_contacts(
    ctx: Context<'_>,
    input: ContactsAccessUpdate,
) -> Result<CollectionAccessUpdate, ToolError> {
    Ok(access::update_contacts(ctx.server, ctx.user, input).await?)
}
