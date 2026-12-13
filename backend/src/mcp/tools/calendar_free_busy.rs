use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::dav::free_busy::{self, FreeBusyResult};

use super::{Context, ToolError};

/// Calendar and time range for a provider free-busy query.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct CalendarFreeBusyArgs {
    /// Local CalDAV calendar ID returned by calendar_list.
    #[schemars(range(min = 1))]
    calendar_id: i64,
    /// Inclusive RFC 3339 start. Fractions round down for the provider request.
    #[schemars(extend("format" = "date-time"), length(min = 20, max = 40))]
    start: String,
    /// Exclusive RFC 3339 end. Fractions round up and the provider range is limited to 366 days.
    #[schemars(extend("format" = "date-time"), length(min = 20, max = 40))]
    end: String,
}

pub(super) async fn query(
    ctx: Context<'_>,
    args: CalendarFreeBusyArgs,
) -> Result<FreeBusyResult, ToolError> {
    if args.calendar_id <= 0 {
        return Err("Supply a positive calendar ID from calendar_list.".into());
    }
    Ok(free_busy::query(
        &ctx.server.store,
        ctx.user,
        args.calendar_id,
        &args.start,
        &args.end,
    )
    .await?)
}
