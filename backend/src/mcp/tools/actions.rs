use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::mail_actions::{
    self, MailActionHistory, MailActionKind, MailActionRequest, MailActionResult,
    MailActionUndoRequest,
    flags::{self, MailFlagsChange, MailFlagsResult},
};

use super::{Context, ToolError};

/// Optional ID of one item.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct OptionalId {
    /// Item ID. Omit to list recent items.
    #[schemars(extend("format" = "uuid"))]
    pub id: Option<String>,
}

/// One mail action result, or recent action history.
#[derive(Serialize, JsonSchema)]
#[serde(untagged)]
pub(in crate::mcp) enum ActionStatus {
    /// The requested action.
    Single(MailActionResult),
    /// Recent actions.
    History(MailActionHistory),
}

pub(super) async fn status(ctx: Context<'_>, input: OptionalId) -> Result<ActionStatus, ToolError> {
    match input.id {
        Some(id) => Ok(ActionStatus::Single(
            mail_actions::get_action(ctx.server, ctx.user, &id).await?,
        )),
        None => Ok(ActionStatus::History(
            mail_actions::list_actions(ctx.server, ctx.user, None).await?,
        )),
    }
}

/// Mark folder copies read or unread.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct MarkRead {
    /// Folder copy IDs (placementId from mail_search), 1 through 100.
    #[schemars(length(min = 1, max = 100))]
    placement_ids: Vec<i64>,
    /// True to mark read, false to mark unread.
    read: bool,
    /// New UUID for each intended operation. Reuse it only to retry the same operation.
    #[schemars(extend("format" = "uuid"))]
    request_id: String,
}

/// Star or unstar folder copies.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct SetFlag {
    /// Folder copy IDs (placementId from mail_search), 1 through 100.
    #[schemars(length(min = 1, max = 100))]
    placement_ids: Vec<i64>,
    /// True to set the IMAP Flagged status, false to clear it.
    flagged: bool,
    /// New UUID for each intended operation. Reuse it only to retry the same operation.
    #[schemars(extend("format" = "uuid"))]
    request_id: String,
}

/// Move folder copies.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct MoveMail {
    /// Folder copy IDs (placementId from mail_search), 1 through 100.
    #[schemars(length(min = 1, max = 100))]
    placement_ids: Vec<i64>,
    /// `archive`, `trash`, `junk`, `not-junk`, or a folder path from mail_folders.
    #[schemars(length(min = 1, max = 512))]
    destination: String,
    /// New UUID for each intended operation. Reuse it only to retry the same operation.
    #[schemars(extend("format" = "uuid"))]
    request_id: String,
    /// Destination mail account. Supply it with a folder path for a move to another account.
    /// Omit it to stay in the source account.
    #[schemars(range(min = 1))]
    account_id: Option<i64>,
}

/// Undo an earlier mail action.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct Undo {
    /// ID of the action to undo, from its result or mail_action_status.
    #[schemars(extend("format" = "uuid"))]
    action_id: String,
    /// New UUID for this undo. Reuse it only to retry the same undo.
    #[schemars(extend("format" = "uuid"))]
    request_id: String,
}

async fn submit(
    ctx: Context<'_>,
    request: MailActionRequest,
) -> Result<MailActionResult, ToolError> {
    Ok(mail_actions::submit_action(ctx.server.clone(), ctx.user, ctx.source, request).await?)
}

pub(super) async fn mark(ctx: Context<'_>, input: MarkRead) -> Result<MailActionResult, ToolError> {
    submit(
        ctx,
        MailActionRequest {
            action: if input.read {
                MailActionKind::Read
            } else {
                MailActionKind::Unread
            },
            message_ids: input.placement_ids,
            request_id: input.request_id,
            folder: None,
            mail_account_id: None,
        },
    )
    .await
}

pub(super) async fn flag(ctx: Context<'_>, input: SetFlag) -> Result<MailActionResult, ToolError> {
    submit(
        ctx,
        MailActionRequest {
            action: if input.flagged {
                MailActionKind::Flag
            } else {
                MailActionKind::Unflag
            },
            message_ids: input.placement_ids,
            request_id: input.request_id,
            folder: None,
            mail_account_id: None,
        },
    )
    .await
}

pub(super) async fn change_flags(
    ctx: Context<'_>,
    input: MailFlagsChange,
) -> Result<MailFlagsResult, ToolError> {
    Ok(flags::change(ctx.server, ctx.user, ctx.source, input).await?)
}

pub(super) async fn move_mail(
    ctx: Context<'_>,
    input: MoveMail,
) -> Result<MailActionResult, ToolError> {
    let action = match input.destination.as_str() {
        "archive" => MailActionKind::Archive,
        "trash" => MailActionKind::Trash,
        "junk" => MailActionKind::Junk,
        "not-junk" => MailActionKind::NotJunk,
        _ => MailActionKind::Move,
    };
    let request = MailActionRequest {
        action,
        message_ids: input.placement_ids,
        request_id: input.request_id,
        folder: (action == MailActionKind::Move).then_some(input.destination),
        mail_account_id: input.account_id,
    };
    if input.account_id.is_some() {
        Ok(mail_actions::submit_destination_action(
            ctx.server.clone(),
            ctx.user,
            ctx.source,
            request,
        )
        .await?)
    } else {
        submit(ctx, request).await
    }
}

pub(super) async fn undo(ctx: Context<'_>, input: Undo) -> Result<MailActionResult, ToolError> {
    Ok(mail_actions::undo_action(
        ctx.server.clone(),
        ctx.user,
        ctx.source,
        &input.action_id,
        MailActionUndoRequest {
            request_id: input.request_id,
        },
    )
    .await?)
}
