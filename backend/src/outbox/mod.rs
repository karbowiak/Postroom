mod compose;
pub(crate) mod drafts;
mod followup;
pub(crate) mod jobs;
mod mime;
pub(crate) mod settings;
mod smtp;

#[cfg(test)]
mod tests;

use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with, put_with},
};
use axum::{
    Json,
    extract::{
        DefaultBodyLimit, Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    http::StatusCode,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{self, RequestSource},
    storage::Store,
};

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/drafts",
            get_with(list, |op| {
                op.summary("List editable drafts.")
                    .description(
                        "Returns the signed-in user's local drafts that are not queued or sent, newest change first. \
                         `query` matches text in the subject, body or recipients. \
                         Pages hold up to 100 drafts. \
                         Returns 400 for an invalid filter or page range.",
                    )
            })
            .post_with(create, |op| {
                op.summary("Create a new, reply or forward draft.")
                    .description(
                        "Creates a local draft. A reply or forward needs `placementId` and quotes that message. \
                         A reply fills the recipients and thread headers, and a forward copies attachments within the draft limits. \
                         The compose signature goes above any quoted text, and a blank draft with an existing `id` returns that draft unchanged. \
                         Returns 404 when the source copy is not a current folder copy or the mail account does not exist.",
                    )
            }),
        )
        .api_route(
            "/api/drafts/{id}",
            get_with(read, |op| {
                op.summary("Read a draft.")
                    .description(
                        "Returns the fields, state, attachments and provider copy status of one local draft. \
                         `attachments` lists the uploaded files that no save has deleted, and `attachmentIds` lists the files the message includes. \
                         Returns 404 when the draft does not exist.",
                    )
            })
            .put_with(save, |op| {
                op.summary("Save a draft revision.")
                    .description(
                        "Replaces the fields of an editable draft and increases `revision`. \
                         `revision` must match the stored revision. \
                         The save deletes each file that `attachmentIds` leaves out, unless the file was uploaded after the draft reached `revision`. \
                         Returns 400 for invalid fields or an attachment of another draft. \
                         Returns 409 when the draft changed or is queued.",
                    )
            })
            .delete_with(discard, |op| {
                op.summary("Discard a draft.")
                    .description(
                        "Deletes an editable draft and its attachments, and schedules removal of its provider copy. \
                         With `revision`, the request fails when the draft changed. \
                         Returns 404 when the draft does not exist and 409 when it is queued, sent or changed.",
                    )
            }),
        )
        .api_route(
            "/api/drafts/{id}/account",
            put_with(move_account, |op| {
                op.summary("Change the sending account of a draft.")
                    .description(
                        "Sets the mail account that sends an editable draft, and increases `revision` when the account changes. \
                         `revision` must match the stored revision. \
                         Returns 404 for an unknown mail account and 409 when the draft changed or is queued.",
                    )
            }),
        )
        .api_route(
            "/api/drafts/{id}/attachments",
            post_with(attach, |op| {
                op.summary("Upload a draft attachment.")
                    .description(
                        "Stores a base64-encoded file for an editable draft and returns its attachment ID. \
                         Add the ID to `attachmentIds` in the next save to include the file in the message. \
                         A save that leaves the ID out deletes the file, unless the file was uploaded after the draft reached the saved `revision`. \
                         A draft holds up to 30 files of at most 10 MB each and 20 MB in total, counting files not yet deleted. \
                         Returns 409 when the draft is queued or sent.",
                    )
                    .response_with::<413, ApiError, _>(|res| {
                        res.description("The file or total attachment size exceeds the draft limit.")
                    })
            })
            .layer(DefaultBodyLimit::max(14 * 1024 * 1024 + 4096)),
        )
        .api_route(
            "/api/drafts/{id}/mirror",
            post_with(mirror, |op| {
                op.summary("Request immediate provider synchronization for an editable draft.")
                    .description(
                        "Schedules an upload of the draft's current revision to the provider's Drafts folder when the provider copy is out of date. \
                         `queued` tells whether this call queued a new job, and `mirrorStatus` gives the state before the upload. \
                         Returns 409 when the draft changed or is no longer editable.",
                    )
            }),
        )
        .api_route(
            "/api/drafts/{id}/send",
            post_with(queue, |op| {
                op.summary("Queue the saved revision for delayed SMTP delivery.")
                    .description(
                        "Queues the draft for delivery when `revision` matches, and returns it with state `queued` and `sendAt`. \
                         The delay comes from the compose settings, and the send can be cancelled until delivery starts. \
                         A draft that is already queued or sent is returned unchanged. \
                         Returns 400 without valid recipients and 409 for a stale revision or an account without SMTP or a Sent folder.",
                    )
            }),
        )
        .api_route(
            "/api/drafts/{id}/cancel",
            post_with(cancel, |op| {
                op.summary("Cancel a queued send.")
                    .description(
                        "Returns a queued draft to the editable state and increases its `revision`. \
                         It works only before delivery starts. \
                         Returns 409 when the draft is not queued or `revision` does not match.",
                    )
            }),
        )
        .api_route(
            "/api/outbox",
            get_with(outbox, |op| {
                op.summary("List messages waiting for delivery.")
                    .description(
                        "Returns the signed-in user's local drafts that are queued, sending, uncertain or sent but not yet filed, newest change first. \
                         It accepts the same filters as the draft list. \
                         Returns 400 for an invalid filter or page range.",
                    )
            }),
        )
        .api_route(
            "/api/configuration/mail/compose",
            get_with(read_compose_settings, |op| {
                op.summary("Read the compose settings.")
                    .description(
                        "Returns the signed-in user's signature, send delay and default sending account. \
                         Missing settings give an empty signature, a 5-second delay and automatic account selection.",
                    )
            })
            .patch_with(update_compose_settings, |op| {
                op.summary("Change the compose settings.")
                    .description(
                        "Changes only the fields in the body and returns the full settings. \
                         The signature holds up to 10,000 bytes, and the send delay is 0 through 30 seconds. \
                         Set `defaultAccount` to null for automatic selection. \
                         Returns 400 outside these limits and 404 for an unknown mail account.",
                    )
            }),
        )
}

pub fn register_workers(workers: &mut riverqueue::Workers, store: Store) -> anyhow::Result<()> {
    jobs::register_workers(workers, store.clone())?;
    followup::register_worker(workers, store)
}

pub async fn enqueue_due(store: &Store, river: &riverqueue::Client) -> anyhow::Result<usize> {
    jobs::enqueue_due(store, river).await
}

fn bad(message: &str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

fn conflict(message: &str) -> ApiError {
    ApiError(StatusCode::CONFLICT, message.into())
}

fn missing(message: &str) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, message.into())
}

/// Path to one local draft.
#[derive(Deserialize, JsonSchema)]
struct DraftPath {
    /// The local draft UUID.
    id: String,
}

type DraftResource = Result<Path<DraftPath>, PathRejection>;

impl DraftPath {
    /// The canonical draft UUID. A malformed path answers 400 with a `Problem`, not plain text.
    fn parse(path: DraftResource) -> Result<String, ApiError> {
        let Path(Self { id }) = path.map_err(|_| bad("Invalid draft or attachment ID."))?;
        drafts::canonical_id(&id)
    }
}

/// The query string as `T`. A malformed query answers 400 with a `Problem`, not plain text.
fn parse_query<T>(input: Result<Query<T>, QueryRejection>, message: &str) -> Result<T, ApiError> {
    input.map(|Query(value)| value).map_err(|_| bad(message))
}

/// The kind of draft to create and its source.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateDraft {
    /// A blank draft by default, or reply, reply-all or forward.
    #[serde(default)]
    mode: drafts::Mode,
    /// Source placement for a reply or forward.
    placement_id: Option<i64>,
    /// Optional creation UUID for an idempotent blank draft.
    id: Option<String>,
    /// Sender override. Replies default to the source account.
    mail_account_id: Option<i64>,
}

/// The full set of draft fields and the revision they replace.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct UpdateDraft {
    /// Revision returned by the last read or save.
    revision: i64,
    #[serde(flatten)]
    fields: drafts::Fields,
}

/// A new sending account for a draft.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveDraft {
    /// New sending account for this editable draft.
    mail_account_id: i64,
    /// Last saved revision.
    revision: i64,
}

/// A file to attach to a draft.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UploadAttachment {
    /// Display name of 1 to 800 bytes. Path components are removed.
    filename: String,
    /// MIME media type of up to 150 bytes. An invalid type becomes `application/octet-stream`.
    content_type: String,
    /// Standard base64-encoded attachment contents.
    base64: String,
}

/// The revision to send.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SendDraft {
    /// Exact saved revision to queue for delivery.
    revision: i64,
}

/// An optional revision check.
#[derive(Deserialize, JsonSchema)]
struct RevisionQuery {
    /// If supplied, reject changes to a different revision.
    revision: Option<i64>,
}

/// A page of local drafts or messages awaiting delivery.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Drafts {
    /// Summaries ordered by the last change, newest first.
    drafts: Vec<drafts::DraftSummary>,
    /// All matching rows before paging.
    total: i64,
    /// Offset for the next page, or null on the last page.
    next_offset: Option<i64>,
}

/// Filter and page a local mail queue.
#[derive(Deserialize, JsonSchema, Default)]
#[serde(deny_unknown_fields)]
struct DraftQuery {
    /// Page size, from 1 through 100. Defaults to 100.
    limit: Option<i64>,
    /// Number of matching rows to skip.
    offset: Option<i64>,
    /// Search the subject, recipients or draft text.
    query: Option<String>,
    /// Restrict results to a sending account.
    #[serde(rename = "mailAccountId")]
    mail_account_id: Option<i64>,
}

/// The result of a discard.
#[derive(Serialize, JsonSchema)]
struct Discarded {
    /// Always true when the request succeeds.
    discarded: bool,
}

async fn list(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<DraftQuery>, QueryRejection>,
) -> Result<Json<Drafts>, ApiError> {
    let query = parse_query(query, "Invalid filter or page range.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    drafts::summaries(&mailbox.db, false, query).await.map(Json)
}

async fn create(
    Actor(user): Actor,
    source: RequestSource,
    State(server): State<Server>,
    Body(input): Body<CreateDraft>,
) -> Result<Json<drafts::Draft>, ApiError> {
    auth::rate_limit_for(
        &server.store,
        source,
        &format!("mail-drafts:{user}"),
        60,
        60_000,
    )
    .await?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        drafts::create(
            &mailbox.db,
            input.mode,
            input.id,
            input.placement_id,
            input.mail_account_id,
        )
        .await?,
    ))
}

async fn read(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
) -> Result<Json<drafts::Draft>, ApiError> {
    let id = DraftPath::parse(path)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(drafts::read(&mailbox.db, &id).await?))
}

async fn save(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    Body(input): Body<UpdateDraft>,
) -> Result<Json<drafts::Draft>, ApiError> {
    let id = DraftPath::parse(path)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        drafts::save(&mailbox.db, &id, input.revision, input.fields).await?,
    ))
}

async fn discard(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    input: Result<Query<RevisionQuery>, QueryRejection>,
) -> Result<Json<Discarded>, ApiError> {
    let id = DraftPath::parse(path)?;
    let input = parse_query(input, "Invalid draft revision.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    drafts::discard(&mailbox.db, &id, input.revision).await?;
    Ok(Json(Discarded { discarded: true }))
}

async fn move_account(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    Body(input): Body<MoveDraft>,
) -> Result<Json<drafts::Draft>, ApiError> {
    let id = DraftPath::parse(path)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        drafts::move_account(&mailbox.db, &id, input.revision, input.mail_account_id).await?,
    ))
}

async fn attach(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    Body(input): Body<UploadAttachment>,
) -> Result<Json<drafts::AttachmentSummary>, ApiError> {
    let id = DraftPath::parse(path)?;
    if input.filename.is_empty() || input.filename.len() > 800 || input.content_type.len() > 150 {
        return Err(bad("The attachment name or content type is invalid."));
    }
    let data = STANDARD
        .decode(input.base64)
        .map_err(|_| bad("Invalid base64 attachment."))?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        drafts::attach(&mailbox.db, &id, input.filename, input.content_type, data).await?,
    ))
}

async fn queue(
    Actor(user): Actor,
    source: RequestSource,
    State(server): State<Server>,
    path: DraftResource,
    Body(input): Body<SendDraft>,
) -> Result<Json<drafts::Draft>, ApiError> {
    let id = DraftPath::parse(path)?;
    auth::rate_limit_for(
        &server.store,
        source,
        &format!("mail-send:{user}"),
        30,
        60_000,
    )
    .await?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        jobs::queue(&server, &mailbox.db, user, &id, input.revision).await?,
    ))
}

async fn cancel(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    input: Result<Query<RevisionQuery>, QueryRejection>,
) -> Result<Json<drafts::Draft>, ApiError> {
    let id = DraftPath::parse(path)?;
    let input = parse_query(input, "Invalid draft revision.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(jobs::cancel(&mailbox.db, &id, input.revision).await?))
}

async fn read_compose_settings(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<compose::ComposeSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut connection = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    Ok(Json(compose::compose(&mut connection).await?))
}

async fn update_compose_settings(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<compose::UpdateComposeSettings>,
) -> Result<Json<compose::ComposeSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(compose::update_compose(&mailbox.db, input).await?))
}

async fn mirror(
    Actor(user): Actor,
    State(server): State<Server>,
    path: DraftResource,
    input: Result<Query<RevisionQuery>, QueryRejection>,
) -> Result<Json<drafts::DraftSyncResult>, ApiError> {
    let id = DraftPath::parse(path)?;
    let input = parse_query(input, "Invalid draft revision.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    drafts::sync_mirror(&server, &mailbox.db, user, &id, input.revision)
        .await
        .map(Json)
}

async fn outbox(
    query: Result<Query<DraftQuery>, QueryRejection>,
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Drafts>, ApiError> {
    let query = parse_query(query, "Invalid filter or page range.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    drafts::summaries(&mailbox.db, true, query).await.map(Json)
}
