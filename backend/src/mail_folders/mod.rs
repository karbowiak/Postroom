mod journal;
mod provider;
#[cfg(test)]
mod tests;

use std::time::Duration;

use aide::axum::{
    ApiRouter,
    routing::{get_with, patch_with, post_with},
};
use axum::{
    Json,
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{RequestSource, rate_limit_for},
    imap::{self, reconcile},
    sync,
};

const BUDGET: Duration = Duration::from_secs(180);
const INTERRUPTED: &str = "The provider outcome could not be confirmed. Refresh the mail account before taking further action.";

fn provider_error(
    op: aide::transform::TransformOperation<'_>,
) -> aide::transform::TransformOperation<'_> {
    op.response_with::<502, ApiError, _>(|res| {
        res.description("IMAP login or folder review failed.")
    })
}

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/folders",
            post_with(create, |op| {
                provider_error(op)
                    .summary("Create a mail folder on the server.")
                    .description(
                        "Creates a folder at a decoded path on the IMAP server of one of the signed-in user's mail accounts. \
                         A folder that already exists gives state `unchanged`, and a run that stops gives state `failed` or `uncertain`. \
                         Repeat `requestId` to read the same result. \
                         Returns 409 when the path is Inbox, the account is busy, or several accounts need a `mailAccountId`.",
                    )
            }),
        )
        .api_route(
            "/api/folders/{id}",
            patch_with(rename, |op| {
                provider_error(op)
                    .summary("Rename a mail folder and its subfolders.")
                    .description(
                        "Renames the folder and its subfolders on the IMAP server to `destination`. \
                         Inbox, special-use and role folders, and trees that contain them, cannot be renamed. \
                         Repeat `requestId` to read the same result. \
                         Returns 404 for an unknown folder. \
                         Returns 409 when the folder changed, is protected, or the destination is taken, or when `requestId` belongs to another operation.",
                    )
            })
            .delete_with(delete, |op| {
                provider_error(op)
                    .summary("Delete a mail folder and its subfolders.")
                    .description(
                        "Moves every message in the folder tree to the account's Trash, then deletes the folders on the IMAP server. \
                         A tree with messages needs a Trash folder and IMAP MOVE support; otherwise the result has state `failed`. \
                         Pass `requestId` in the query string and repeat it to read the same result. \
                         Returns 404 for an unknown folder. \
                         Returns 409 when the folder changed or is protected, or when `requestId` belongs to another operation.",
                    )
            }),
        )
        .api_route(
            "/api/folder-operations/{id}",
            get_with(status, |op| {
                op.summary("Read the status of a folder operation.")
                    .description(
                        "Returns the recorded result of a folder create, rename or delete by its request UUID. \
                         It sends no commands to the mail server. \
                         A `running` operation whose account is no longer locked is marked `uncertain`. \
                         Returns 404 when no folder operation has this request ID.",
                    )
            }),
        )
}

/// A folder change for one mail account, used by the MCP folder tool.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum MailFolderRequest {
    /// Create a folder.
    Create {
        /// Decoded path, including any parent folders.
        path: String,
        /// Mail account. Omit when only one mail account is configured.
        #[serde(rename = "mailAccountId")]
        mail_account_id: Option<i64>,
        /// Caller-generated UUID. Repeat it to read the same result.
        #[serde(rename = "requestId")]
        request_id: String,
    },
    /// Rename a folder and its subfolders.
    Rename {
        /// Decoded path of the folder to rename.
        path: String,
        /// New decoded path, including any parent folders.
        destination: String,
        /// Mail account. Omit when only one mail account is configured.
        #[serde(rename = "mailAccountId")]
        mail_account_id: Option<i64>,
        /// Caller-generated UUID. Repeat it to read the same result.
        #[serde(rename = "requestId")]
        request_id: String,
    },
    /// Move a folder tree's messages to Trash, then delete the folders.
    Delete {
        /// Decoded path of the folder to delete.
        path: String,
        /// Mail account. Omit when only one mail account is configured.
        #[serde(rename = "mailAccountId")]
        mail_account_id: Option<i64>,
        /// Caller-generated UUID. Repeat it to read the same result.
        #[serde(rename = "requestId")]
        request_id: String,
    },
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Operation {
    Create { path: String },
    Rename { path: String, destination: String },
    Delete { path: String },
}

impl Operation {
    fn path(&self) -> &str {
        match self {
            Self::Create { path } | Self::Rename { path, .. } | Self::Delete { path } => path,
        }
    }

    fn destination(&self) -> Option<&str> {
        match self {
            Self::Rename { destination, .. } => Some(destination),
            _ => None,
        }
    }

    fn action(&self) -> MailFolderAction {
        match self {
            Self::Create { .. } => MailFolderAction::Create,
            Self::Rename { .. } => MailFolderAction::Rename,
            Self::Delete { .. } => MailFolderAction::Delete,
        }
    }
}

/// Kind of folder operation: `create`, `rename` or `delete`.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailFolderAction {
    Create,
    Rename,
    Delete,
}

/// Progress of a folder operation.
///
/// - `running`: the operation has not finished.
/// - `applied`: the server confirmed every change.
/// - `unchanged`: the server already matched the request, so Postroom sent no change.
/// - `failed`: the operation stopped before any change.
/// - `partial`: the operation stopped after some changes.
/// - `uncertain`: a server write has an unknown outcome. Refresh the account before more changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum MailFolderState {
    Running,
    #[sqlx(rename = "done")]
    Applied,
    Unchanged,
    Failed,
    Partial,
    Uncertain,
}

/// The recorded result of a folder operation.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MailFolderResult {
    /// Request UUID that identifies the operation.
    request_id: String,
    /// Mail account that holds the folder.
    mail_account_id: i64,
    /// Kind of operation.
    action: MailFolderAction,
    /// Decoded folder path from the request.
    path: String,
    /// New decoded path of a rename, or null.
    destination: Option<String>,
    /// Progress of the operation.
    state: MailFolderState,
    /// Number of folder changes that the provider confirmed and Postroom recorded.
    changed_folders: i64,
    /// Number of messages confirmed in Trash during deletion.
    moved_messages: i64,
    /// Reason the operation stopped, written for the user, or null.
    error: Option<String>,
}

fn problem(status: StatusCode, message: &'static str) -> ApiError {
    ApiError(status, message.into())
}

fn parse_request_id(value: &str) -> Result<String, ApiError> {
    let bad_id = || problem(StatusCode::BAD_REQUEST, "A valid request ID is required.");
    let id = Uuid::try_parse(value).map_err(|_| bad_id())?;
    if value.len() != 36 || id.is_nil() {
        return Err(bad_id());
    }
    Ok(id.hyphenated().to_string())
}

fn validate(input: MailFolderRequest) -> Result<(String, Option<i64>, Operation), ApiError> {
    let (request_id, account, operation) = match input {
        MailFolderRequest::Create {
            path,
            mail_account_id,
            request_id,
        } => (request_id, mail_account_id, Operation::Create { path }),
        MailFolderRequest::Rename {
            path,
            destination,
            mail_account_id,
            request_id,
        } => (
            request_id,
            mail_account_id,
            Operation::Rename { path, destination },
        ),
        MailFolderRequest::Delete {
            path,
            mail_account_id,
            request_id,
        } => (request_id, mail_account_id, Operation::Delete { path }),
    };
    for path in [Some(operation.path()), operation.destination()]
        .into_iter()
        .flatten()
    {
        if path.trim().is_empty()
            || path.chars().count() > 512
            || path.chars().any(char::is_control)
        {
            return Err(problem(
                StatusCode::BAD_REQUEST,
                "Choose a valid mail folder path.",
            ));
        }
        if path.eq_ignore_ascii_case("INBOX") {
            return Err(problem(
                StatusCode::CONFLICT,
                "Inbox is a protected folder.",
            ));
        }
    }
    if account.is_some_and(|id| id <= 0) {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "Choose a valid mail account.",
        ));
    }
    Ok((parse_request_id(&request_id)?, account, operation))
}

/// A new folder, given its decoded path within a mail account.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateFolder {
    /// Omit when only one mail account is configured.
    mail_account_id: Option<i64>,
    /// Decoded path including any parent folders.
    path: String,
    /// Unique request UUID. Repeat it to read the same result.
    request_id: String,
}

/// A replacement path for a folder and its descendants.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameFolder {
    /// Decoded path including any parent folders.
    destination: String,
    /// Unique request UUID. Repeat it to read the same result.
    request_id: String,
}

/// Identify a deletion so a repeated request cannot remove a new folder.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteFolder {
    /// Unique request UUID. Repeat it to read the same result.
    request_id: String,
}

/// Path to one folder.
#[derive(Deserialize, JsonSchema)]
struct FolderPath {
    /// Folder ID from the account's folder list.
    id: i64,
}

impl FolderPath {
    /// The folder ID. A malformed path answers 400 with a `Problem`, not plain text.
    fn parse(path: Result<Path<Self>, PathRejection>) -> Result<i64, ApiError> {
        path.map(|Path(path)| path.id)
            .map_err(|_| problem(StatusCode::BAD_REQUEST, "A valid folder ID is required."))
    }
}

/// Path to one folder operation.
#[derive(Deserialize, JsonSchema)]
struct OperationPath {
    /// Original request UUID.
    id: String,
}

async fn create(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    Body(input): Body<CreateFolder>,
) -> Result<Json<MailFolderResult>, ApiError> {
    manage(
        &server,
        user,
        source,
        MailFolderRequest::Create {
            path: input.path,
            mail_account_id: input.mail_account_id,
            request_id: input.request_id,
        },
    )
    .await
    .map(Json)
}

async fn rename(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    path: Result<Path<FolderPath>, PathRejection>,
    Body(input): Body<RenameFolder>,
) -> Result<Json<MailFolderResult>, ApiError> {
    change_folder(
        &server,
        user,
        source,
        FolderPath::parse(path)?,
        input.request_id,
        Some(input.destination),
    )
    .await
}

async fn delete(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    path: Result<Path<FolderPath>, PathRejection>,
    input: Result<Query<DeleteFolder>, QueryRejection>,
) -> Result<Json<MailFolderResult>, ApiError> {
    let id = FolderPath::parse(path)?;
    let Query(input) =
        input.map_err(|_| problem(StatusCode::BAD_REQUEST, "A valid request ID is required."))?;
    change_folder(&server, user, source, id, input.request_id, None).await
}

async fn change_folder(
    server: &Server,
    user: i64,
    source: RequestSource,
    id: i64,
    key: String,
    destination: Option<String>,
) -> Result<Json<MailFolderResult>, ApiError> {
    let request_id = parse_request_id(&key)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    // A replay needs the original path even after the folder was renamed or removed.
    let found:Option<(i64,String)>=sqlx::query_as("SELECT payload->>'accountId',payload->>'$.request.path' FROM actions
         WHERE request_id=?1 AND type='folder' AND payload->>'folderId'=?2
         UNION ALL SELECT account_id,name FROM folders WHERE id=?2 AND NOT EXISTS(SELECT 1 FROM actions WHERE request_id=?1)
         LIMIT 1").bind(&request_id).bind(id).fetch_optional(&mailbox.db).await.map_err(ApiError::internal)?;
    let Some((account, path)) = found else {
        // The request ID already names another operation, as in `repeat`.
        let used: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM actions WHERE request_id=?)")
                .bind(&request_id)
                .fetch_one(&mailbox.db)
                .await
                .map_err(ApiError::internal)?;
        return Err(if used {
            problem(
                StatusCode::CONFLICT,
                "The request ID already belongs to a different folder operation.",
            )
        } else {
            ApiError::not_found("Folder not found.")
        });
    };
    let mail_account_id = Some(account);
    let input = match destination {
        Some(destination) => MailFolderRequest::Rename {
            path,
            mail_account_id,
            request_id,
            destination,
        },
        None => MailFolderRequest::Delete {
            path,
            mail_account_id,
            request_id,
        },
    };
    manage_inner(server, user, source, input, Some(id))
        .await
        .map(Json)
}

/// Read a folder operation's durable status without issuing provider commands.
async fn status(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    path: Result<Path<OperationPath>, PathRejection>,
) -> Result<Json<MailFolderResult>, ApiError> {
    let Path(path) =
        path.map_err(|_| problem(StatusCode::BAD_REQUEST, "A valid request ID is required."))?;
    rate_limit_for(
        &server.store,
        source,
        &format!("mail-folder-status-{user}"),
        120,
        60_000,
    )
    .await?;
    let request_id = parse_request_id(&path.id)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let entry = journal::load(&mailbox.db, &request_id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| problem(StatusCode::NOT_FOUND, "Folder operation not found."))?;
    Ok(Json(
        review_existing(&server, user, &mailbox.db, entry).await?,
    ))
}

/// Apply a typed operation for an authenticated Postroom user.
pub(crate) async fn manage(
    server: &Server,
    user: i64,
    source: RequestSource,
    input: MailFolderRequest,
) -> Result<MailFolderResult, ApiError> {
    manage_inner(server, user, source, input, None).await
}

async fn manage_inner(
    server: &Server,
    user: i64,
    source: RequestSource,
    input: MailFolderRequest,
    folder_id: Option<i64>,
) -> Result<MailFolderResult, ApiError> {
    rate_limit_for(
        &server.store,
        source,
        &format!("mail-folders-{user}"),
        30,
        60_000,
    )
    .await?;
    let (request_id, account, operation) = validate(input)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let request = serde_json::to_string(&operation).map_err(ApiError::internal)?;
    if let Some(entry) = journal::load(db, &request_id)
        .await
        .map_err(ApiError::internal)?
    {
        return repeat(server, user, db, entry, account, &request).await;
    }
    let account = select_account(db, account).await?;
    let Some(guard) =
        imap::wait_service_lock(&server.store, user, account, imap::INTERACTIVE_LOCK_WAIT)
            .await
            .map_err(ApiError::internal)?
    else {
        if let Some(entry) = journal::load(db, &request_id)
            .await
            .map_err(ApiError::internal)?
        {
            return repeat(server, user, db, entry, Some(account), &request).await;
        }
        return Err(problem(
            StatusCode::CONFLICT,
            "The mail account is busy. Try again shortly.",
        ));
    };
    if let Some(entry) = journal::load(db, &request_id)
        .await
        .map_err(ApiError::internal)?
    {
        drop(guard);
        return repeat(server, user, db, entry, Some(account), &request).await;
    }
    if let Some(id) = folder_id
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE id=? AND account_id=? AND name=?)",
        )
        .bind(id)
        .bind(account)
        .bind(operation.path())
        .fetch_one(db)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::conflict("The selected folder has changed."));
    }
    let service = imap::service(db, account)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| problem(StatusCode::NOT_FOUND, "Mail account not found."))?;
    if !imap::active_user(&server.store, user)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(problem(
            StatusCode::FORBIDDEN,
            "The Postroom account is disabled.",
        ));
    }
    let mut session = service.login(&server.store, user).await.map_err(|_| {
        problem(
            StatusCode::BAD_GATEWAY,
            "Could not connect to the mail server.",
        )
    })?;
    let overrides = serde_json::from_str(&service.folder_overrides).map_err(ApiError::internal)?;
    let mut folders = reconcile::discover(&mut session)
        .await
        .map_err(provider::read_problem)?;
    reconcile::assign_roles(&mut folders, &overrides);
    let plan = provider::plan(&operation, folders, &overrides)?;
    let change = plan.is_change();
    if change {
        // Reserve reconciliation before sending a provider write. The worker shares
        // this service lock, so it sees the completed change or an interrupted run.
        sync::enqueue_service(&server.store, &server.queue, user, account)
            .await
            .map_err(ApiError::internal)?;
    }
    let entry = match journal::reserve(db, &service, &request_id, &request, change, folder_id)
        .await
        .map_err(ApiError::internal)?
    {
        journal::Reservation::Existing(entry) => {
            drop(guard);
            return repeat(server, user, db, entry, Some(account), &request).await;
        }
        journal::Reservation::Blocked => {
            return Err(problem(
                StatusCode::CONFLICT,
                "Review the previous unconfirmed operation before attempting this change.",
            ));
        }
        journal::Reservation::Changed => {
            return Err(problem(
                StatusCode::CONFLICT,
                "The mail account changed. Refresh and try again.",
            ));
        }
        journal::Reservation::New(entry) => entry,
    };
    if !change {
        return entry.result().map_err(ApiError::internal);
    }
    let run = provider::execute(&mut session, &service, &overrides, db, &request_id, plan);
    let error = match tokio::time::timeout(BUDGET, run).await {
        Ok(Ok(())) => None,
        Ok(Err(failure)) => Some(failure),
        Err(_) => Some(provider::Failure::Uncertain(INTERRUPTED)),
    };
    journal::finish(db, &request_id, error)
        .await
        .map_err(ApiError::internal)?
        .result()
        .map_err(ApiError::internal)
}

async fn select_account(db: &SqlitePool, account: Option<i64>) -> Result<i64, ApiError> {
    use crate::db::accounts;
    let mut conn = db.acquire().await.map_err(ApiError::internal)?;
    let accounts = accounts::list_kind(&mut conn, accounts::Kind::Mail)
        .await
        .map_err(ApiError::internal)?
        .into_iter()
        .map(|row| row.id)
        .filter(|id| account.is_none_or(|a| a == *id))
        .collect::<Vec<_>>();
    match accounts.as_slice() {
        [id] => Ok(*id),
        [] => Err(problem(StatusCode::NOT_FOUND, "Mail account not found.")),
        _ => Err(problem(
            StatusCode::CONFLICT,
            "Choose a mail account for this folder.",
        )),
    }
}

async fn repeat(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    entry: journal::Entry,
    account: Option<i64>,
    request: &str,
) -> Result<MailFolderResult, ApiError> {
    if account.is_some_and(|account| account != entry.service_id) || entry.request != request {
        return Err(problem(
            StatusCode::CONFLICT,
            "The request ID already belongs to a different folder operation.",
        ));
    }
    review_existing(server, user, db, entry).await
}

async fn review_existing(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    mut entry: journal::Entry,
) -> Result<MailFolderResult, ApiError> {
    if entry.state == MailFolderState::Running
        && let Some(_guard) = imap::try_service_lock(&server.store, user, entry.service_id)
            .map_err(ApiError::internal)?
    {
        entry = journal::interrupt(db, &entry.request_id)
            .await
            .map_err(ApiError::internal)?;
    }
    entry.result().map_err(ApiError::internal)
}
