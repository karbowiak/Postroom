use base64::{Engine as _, engine::general_purpose::STANDARD};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    auth::rate_limit_for,
    outbox::{
        drafts::{
            self, AttachmentSummary, Draft, DraftSummary, DraftSyncResult, Fields, Mode,
            canonical_id,
        },
        jobs,
    },
};

use super::{Context, ToolError, actions::OptionalId};

/// Drafts and Outbox items.
#[derive(Serialize, JsonSchema)]
pub(in crate::mcp) struct DraftList {
    /// Draft and Outbox status summaries.
    drafts: Vec<DraftSummary>,
}

/// One draft, or the draft and Outbox list.
#[derive(Serialize, JsonSchema)]
#[serde(untagged)]
pub(in crate::mcp) enum DraftResult {
    /// The requested draft with its revision and contents.
    Single(Box<Draft>),
    /// All drafts and Outbox items.
    List(DraftList),
}

pub(super) async fn read(ctx: Context<'_>, input: OptionalId) -> Result<DraftResult, ToolError> {
    let mailbox = ctx.mailbox().await?;
    match input.id {
        Some(id) => Ok(DraftResult::Single(Box::new(
            drafts::read(&mailbox.db, &canonical_id(&id)?).await?,
        ))),
        None => Ok(DraftResult::List(DraftList {
            drafts: drafts::list(&mailbox.db).await?,
        })),
    }
}

/// A new draft.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "McpDraftCreate")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct Create {
    /// A blank draft by default, or reply, reply-all or forward.
    #[serde(default)]
    mode: Mode,
    /// Source folder copy for a reply or forward.
    #[schemars(range(min = 1))]
    placement_id: Option<i64>,
    /// Optional UUID that makes the creation idempotent. Reuse it when you retry.
    #[schemars(extend("format" = "uuid"))]
    creation_id: Option<String>,
    /// Sending mail account. Replies default to the source account.
    #[schemars(range(min = 1))]
    account_id: Option<i64>,
}

pub(super) async fn create(ctx: Context<'_>, input: Create) -> Result<Draft, ToolError> {
    let mailbox = ctx.mailbox().await?;
    rate_limit_for(
        &ctx.server.store,
        ctx.source,
        &format!("mail-drafts:{}", ctx.user),
        60,
        60_000,
    )
    .await?;
    Ok(drafts::create(
        &mailbox.db,
        input.mode,
        input.creation_id,
        input.placement_id,
        input.account_id,
    )
    .await?)
}

/// The full set of draft fields and the revision they replace. For mail_send, the fields must
/// match the reviewed draft exactly.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(rename = "McpDraftFields")]
pub(in crate::mcp) struct Save {
    /// Draft ID.
    #[schemars(extend("format" = "uuid"))]
    id: String,
    /// Revision returned by the last read or save.
    #[schemars(range(min = 0))]
    revision: i64,
    /// Recipient addresses, checked again at send time.
    #[schemars(length(max = 100))]
    to: Vec<String>,
    /// Visible copies.
    #[schemars(length(max = 100))]
    #[serde(default)]
    cc: Vec<String>,
    /// Blind copies. These addresses are omitted from the submitted MIME headers.
    #[schemars(length(max = 100))]
    #[serde(default)]
    bcc: Vec<String>,
    /// Single-line message subject.
    #[schemars(length(max = 998))]
    subject: String,
    /// Plain text body, including any signature and quoted material.
    #[schemars(length(max = 1_000_000))]
    text: String,
    /// Message-ID of the parent in a reply thread.
    in_reply_to: Option<String>,
    /// Earlier Message-IDs in thread order.
    #[schemars(length(max = 50))]
    #[serde(default)]
    references: Vec<String>,
    /// Uploaded attachment UUIDs to keep, in MIME order.
    #[schemars(length(max = 30))]
    #[serde(default)]
    attachment_ids: Vec<String>,
}

impl Save {
    fn into_parts(self) -> Result<(String, i64, Fields), ToolError> {
        let fields = Fields {
            to: self.to,
            cc: self.cc,
            bcc: self.bcc,
            subject: self.subject,
            text: self.text,
            in_reply_to: self.in_reply_to,
            references: self.references,
            attachment_ids: self.attachment_ids,
        };
        Ok((canonical_id(&self.id)?, self.revision, fields))
    }
}

pub(super) async fn save(ctx: Context<'_>, input: Save) -> Result<Draft, ToolError> {
    let mailbox = ctx.mailbox().await?;
    let (id, revision, fields) = input.into_parts()?;
    Ok(drafts::save(&mailbox.db, &id, revision, fields).await?)
}

/// Draft to copy to the IMAP Drafts folder.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "McpDraftSync")]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct SyncDraft {
    /// Draft ID.
    #[schemars(extend("format" = "uuid"))]
    id: String,
    /// Required revision. Omit to copy the current revision.
    #[schemars(range(min = 0))]
    revision: Option<i64>,
}

pub(super) async fn sync(ctx: Context<'_>, input: SyncDraft) -> Result<DraftSyncResult, ToolError> {
    if input.revision.is_some_and(|revision| revision < 0) {
        return Err("Use a nonnegative draft revision.".into());
    }
    let id = canonical_id(&input.id)?;
    let mailbox = ctx.mailbox().await?;
    Ok(drafts::sync_mirror(ctx.server, &mailbox.db, ctx.user, &id, input.revision).await?)
}

/// Draft to discard.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "McpDraftDiscard")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct Discard {
    /// Draft ID.
    #[schemars(extend("format" = "uuid"))]
    id: String,
    /// Current revision of the draft.
    #[schemars(range(min = 0))]
    revision: i64,
}

/// Result of a draft discard.
#[derive(Serialize, JsonSchema)]
pub(in crate::mcp) struct Discarded {
    /// Always true after a successful discard.
    discarded: bool,
}

pub(super) async fn discard(ctx: Context<'_>, input: Discard) -> Result<Discarded, ToolError> {
    let mailbox = ctx.mailbox().await?;
    let id = canonical_id(&input.id)?;
    drafts::discard(&mailbox.db, &id, Some(input.revision)).await?;
    Ok(Discarded { discarded: true })
}

/// A file to attach to a draft.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "McpDraftAttachmentUpload")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct Upload {
    /// Editable draft ID.
    #[schemars(extend("format" = "uuid"))]
    draft_id: String,
    /// File name, up to 200 characters.
    #[schemars(length(min = 1, max = 200))]
    filename: String,
    /// MIME type, such as `application/pdf`.
    #[schemars(length(max = 150))]
    content_type: String,
    /// File bytes in standard base64.
    #[schemars(length(min = 1, max = 13_981_016))]
    data: String,
}

pub(super) async fn attach(
    ctx: Context<'_>,
    input: Upload,
) -> Result<AttachmentSummary, ToolError> {
    if input.filename.is_empty()
        || input.filename.chars().count() > 200
        || input.content_type.len() > 150
        || input.data.len() > 13_981_016
    {
        return Err(ToolError::Invalid(
            "The attachment name, content type or data is invalid.",
        ));
    }
    let id = canonical_id(&input.draft_id)?;
    let data = STANDARD
        .decode(input.data)
        .map_err(|_| ToolError::Invalid("Invalid base64 attachment."))?;
    let mailbox = ctx.mailbox().await?;
    Ok(drafts::attach(&mailbox.db, &id, input.filename, input.content_type, data).await?)
}

pub(super) async fn send(ctx: Context<'_>, input: Save) -> Result<Draft, ToolError> {
    let (id, revision, fields) = input.into_parts()?;
    fields.validate()?;
    let mailbox = ctx.mailbox().await?;
    rate_limit_for(
        &ctx.server.store,
        ctx.source,
        &format!("mail-send:{}", ctx.user),
        30,
        60_000,
    )
    .await?;
    Ok(jobs::queue_reviewed(ctx.server, &mailbox.db, ctx.user, &id, revision, &fields).await?)
}

/// Queued draft to cancel.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "McpDraftCancel")]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct Cancel {
    /// Draft ID.
    #[schemars(extend("format" = "uuid"))]
    id: String,
    /// Reviewed revision, when available.
    #[schemars(range(min = 0))]
    revision: Option<i64>,
}

pub(super) async fn cancel(ctx: Context<'_>, input: Cancel) -> Result<Draft, ToolError> {
    let mailbox = ctx.mailbox().await?;
    let id = canonical_id(&input.id)?;
    Ok(jobs::cancel(&mailbox.db, &id, input.revision).await?)
}
