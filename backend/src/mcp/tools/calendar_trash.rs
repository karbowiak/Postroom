use crate::dav::calendar_trash::{
    self, CalendarTrashList, CalendarTrashRequest, CalendarTrashRestore,
    CalendarTrashRestoreRequest,
};

use super::{Context, ToolError};

pub(super) async fn list(
    ctx: Context<'_>,
    input: CalendarTrashRequest,
) -> Result<CalendarTrashList, ToolError> {
    Ok(calendar_trash::list(ctx.server, ctx.user, input).await?)
}

pub(super) async fn restore(
    ctx: Context<'_>,
    input: CalendarTrashRestoreRequest,
) -> Result<CalendarTrashRestore, ToolError> {
    Ok(calendar_trash::restore(ctx.server, ctx.user, input).await?)
}
