use crate::dav::{
    Kind,
    capabilities::{
        collection_delete::{self, CollectionDeleteRequest, CollectionDeleteResult},
        object_lock::{self, ObjectLockRequest, ObjectLockResult},
    },
};

use super::{Context, ToolError};

pub(super) async fn calendar_delete(
    ctx: Context<'_>,
    input: CollectionDeleteRequest,
) -> Result<CollectionDeleteResult, ToolError> {
    Ok(collection_delete::submit(ctx.server, ctx.user, Kind::Caldav, input).await?)
}

pub(super) async fn contacts_delete(
    ctx: Context<'_>,
    input: CollectionDeleteRequest,
) -> Result<CollectionDeleteResult, ToolError> {
    Ok(collection_delete::submit(ctx.server, ctx.user, Kind::Carddav, input).await?)
}

pub(super) async fn calendar_lock(
    ctx: Context<'_>,
    input: ObjectLockRequest,
) -> Result<ObjectLockResult, ToolError> {
    Ok(object_lock::submit(ctx.server, ctx.user, Kind::Caldav, input).await?)
}

pub(super) async fn contacts_lock(
    ctx: Context<'_>,
    input: ObjectLockRequest,
) -> Result<ObjectLockResult, ToolError> {
    Ok(object_lock::submit(ctx.server, ctx.user, Kind::Carddav, input).await?)
}
