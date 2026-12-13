use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::types::Json;

use crate::{
    mail_folders::{self, MailFolderRequest, MailFolderResult},
    mail_grouped::{self, BundleCount, Collection as GroupedCollection},
    search_ai::classifier::{
        labels::{self, LabelMirroringStatus, LabelRetry, LabelSelection},
        tags::{self, DeletedTag, EditTag, TagColor, TagDefinition, TagMessages, TaggedMessages},
    },
};

use super::{Context, EmptyArgs, ToolError};

/// Create or rename a mail folder. The action field selects the operation.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
#[schemars(rename = "McpFolderManageArgs")]
pub(in crate::mcp) enum FolderArgs {
    /// Create a folder.
    Create {
        /// Decoded path of the new folder.
        #[schemars(length(min = 1, max = 512))]
        path: String,
        /// Mail account. Required when several accounts are configured.
        #[serde(rename = "accountId")]
        #[schemars(range(min = 1))]
        account_id: Option<i64>,
        /// New UUID for each intended operation. Reuse it to read the original result.
        #[serde(rename = "requestId")]
        #[schemars(extend("format" = "uuid"))]
        request_id: String,
    },
    /// Rename a folder.
    Rename {
        /// Decoded path of the existing folder, from mail_folders.
        #[schemars(length(min = 1, max = 512))]
        path: String,
        /// New decoded path.
        #[schemars(length(min = 1, max = 512))]
        destination: String,
        /// Mail account. Required when several accounts are configured.
        #[serde(rename = "accountId")]
        #[schemars(range(min = 1))]
        account_id: Option<i64>,
        /// New UUID for each intended operation. Reuse it to read the original result.
        #[serde(rename = "requestId")]
        #[schemars(extend("format" = "uuid"))]
        request_id: String,
    },
}

pub(super) async fn folder(
    ctx: Context<'_>,
    args: FolderArgs,
) -> Result<MailFolderResult, ToolError> {
    let request = match args {
        FolderArgs::Create {
            path,
            account_id,
            request_id,
        } => MailFolderRequest::Create {
            path,
            mail_account_id: account_id,
            request_id,
        },
        FolderArgs::Rename {
            path,
            destination,
            account_id,
            request_id,
        } => MailFolderRequest::Rename {
            path,
            destination,
            mail_account_id: account_id,
            request_id,
        },
    };
    Ok(mail_folders::manage(ctx.server, ctx.user, ctx.source, request).await?)
}

/// Mail collection by folder role.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "McpLabelCollection")]
enum Collection {
    Sent,
    Archive,
    Junk,
    Trash,
}

impl Collection {
    fn grouped(&self) -> GroupedCollection {
        match self {
            Self::Sent => GroupedCollection::Sent,
            Self::Archive => GroupedCollection::Archive,
            Self::Junk => GroupedCollection::Junk,
            Self::Trash => GroupedCollection::Trash,
        }
    }

    fn role(&self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Archive => "archive",
            Self::Junk => "junk",
            Self::Trash => "trash",
        }
    }
}

/// Scope for label inspection. Choose a folder or a collection, not both.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct SelectionArgs {
    /// Mail account to inspect. Omit for all accounts.
    #[schemars(range(min = 1))]
    account_id: Option<i64>,
    /// Folder wire path from mail_folders.
    #[schemars(length(min = 1, max = 1000))]
    folder: Option<String>,
    /// Folders with this role.
    collection: Option<Collection>,
    #[schemars(length(min = 1, max = 100))]
    /// Logical message IDs from mail_search, across all copies in scope.
    message_ids: Option<Vec<i64>>,
}

/// Labels in the requested scope.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct Selection {
    /// All tag definitions in display order.
    tags: Vec<TagDefinition>,
    /// Number of distinct logical messages in the requested scope.
    indexed_messages: i64,
    /// Label state of the requested messages. Omitted without messageIds.
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<LabelSelection>,
    /// Mirroring status for the requested account, or for all accounts when omitted.
    mirroring: Vec<LabelMirroringStatus>,
    /// Accepted messages per tag in the requested scope, as the Inbox bundle counts show them.
    bundle_counts: Vec<BundleCount>,
    /// Reserved for notes about limits of the result. The tool reports no such limits now, so
    /// the list is empty. It stays part of the output contract.
    warnings: Vec<&'static str>,
}

pub(super) async fn selection(
    ctx: Context<'_>,
    args: SelectionArgs,
) -> Result<Selection, ToolError> {
    if args.account_id.is_some_and(|id| id <= 0) {
        return Err("Supply a positive mail account ID.".into());
    }
    if args.folder.is_some() && args.collection.is_some() {
        return Err("Choose a folder or a collection.".into());
    }
    if args.folder.as_ref().is_some_and(|name| {
        name.trim().is_empty() || name.chars().count() > 1000 || name.chars().any(char::is_control)
    }) {
        return Err("Supply a valid folder path up to 1,000 characters.".into());
    }
    let mailbox = ctx.mailbox().await?;
    let mut tx = mailbox.db.begin().await?;
    let mirroring = labels::mirroring(&mut tx, args.account_id).await?;
    if args.account_id.is_some() && mirroring.is_empty() {
        return Err(ToolError::NotFound);
    }
    let ids = args.message_ids;
    let selection = match &ids {
        Some(ids) => Some(labels::selection_on(&mut tx, ids.clone()).await?),
        None => None,
    };
    let (indexed_messages, selected_in_scope, selected_requested): (i64, i64, i64) =
        sqlx::query_as(
            "WITH selected AS (SELECT DISTINCT value FROM json_each(?4))
             SELECT count(DISTINCT p.message_id),
                    count(DISTINCT p.message_id) FILTER(WHERE p.message_id IN (SELECT value FROM selected)),
                    (SELECT count(*) FROM selected)
             FROM folders f JOIN placements p ON p.folder_id=f.id
             WHERE f.selectable AND f.uid_validity=p.uid_validity AND (?1 IS NULL OR f.account_id=?1)
               AND (?2 IS NULL OR f.path=?2)
               AND (?3 IS NULL OR f.role=?3)",
        )
        .bind(args.account_id)
        .bind(&args.folder)
        .bind(args.collection.as_ref().map(Collection::role))
        .bind(Json(ids.unwrap_or_default()))
        .fetch_one(&mut *tx)
        .await?;
    if selected_in_scope != selected_requested {
        return Err(ToolError::NotFound);
    }
    let tags = tags::ordered_tags(&mut tx).await?;
    tx.commit().await?;
    let bundle_counts = mail_grouped::scoped_bundle_counts(
        &ctx.server.store,
        ctx.user,
        args.account_id,
        args.folder,
        args.collection.as_ref().map(Collection::grouped),
    )
    .await?;
    Ok(Selection {
        tags,
        indexed_messages,
        selection,
        mirroring,
        bundle_counts,
        warnings: Vec::new(),
    })
}

/// One label.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct LabelId {
    /// Label (tag) ID from mail_tags.
    #[schemars(range(min = 1))]
    id: i64,
}

/// New fields for an existing label.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct UpdateLabel {
    /// Label (tag) ID from mail_tags.
    #[schemars(range(min = 1))]
    id: i64,
    /// Unique name, up to 40 characters.
    #[schemars(length(min = 1, max = 40))]
    name: String,
    /// Display color.
    color: TagColor,
    /// Up to 500 characters describing when the AI tagging model should apply the label.
    #[serde(default)]
    #[schemars(length(max = 500))]
    description: String,
    /// Bundle members in the Inbox. Omit to keep the current choice.
    bundle: Option<bool>,
}

pub(super) async fn create(ctx: Context<'_>, input: EditTag) -> Result<TagDefinition, ToolError> {
    Ok(tags::save_tag(&ctx.mailbox().await?.db, None, input).await?)
}

pub(super) async fn update(
    ctx: Context<'_>,
    input: UpdateLabel,
) -> Result<TagDefinition, ToolError> {
    let edit = EditTag {
        name: input.name,
        color: input.color,
        description: input.description,
        bundle: input.bundle,
    };
    Ok(tags::save_tag(&ctx.mailbox().await?.db, Some(input.id), edit).await?)
}

pub(super) async fn delete(ctx: Context<'_>, input: LabelId) -> Result<DeletedTag, ToolError> {
    Ok(tags::delete_unused_tag(&ctx.mailbox().await?.db, input.id).await?)
}

pub(super) async fn change(
    ctx: Context<'_>,
    input: TagMessages,
) -> Result<TaggedMessages, ToolError> {
    Ok(tags::change_tags(&ctx.mailbox().await?.db, input).await?)
}

pub(super) async fn retry(ctx: Context<'_>, _: EmptyArgs) -> Result<LabelRetry, ToolError> {
    Ok(labels::retry(&ctx.mailbox().await?.db).await?)
}
