pub(crate) mod flags;
mod journal;
pub(crate) use journal::settle_uncertain;
pub(crate) mod protocol;
#[cfg(test)]
mod tests;
mod transfer;
mod triage;
mod undo;

use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    time::Duration,
};

use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
use anyhow::Result;
use async_imap::Session;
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
use tracing::Instrument;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{RequestSource, rate_limit_for},
    imap::{
        self,
        transport::{self, Wire},
    },
    storage::Store,
    sync,
};
use journal::{Plan, Reservation};

const ACTION_BUDGET: Duration = Duration::from_secs(180);
const ACCOUNT_LOCK_WAIT: Duration = Duration::from_secs(30);
const ACCOUNT_LOCK_RETRY: Duration = Duration::from_millis(250);
pub(super) const JOURNAL_LIFETIME: i64 = 210;
const STALE_REVIEW: &str = "The message or destination changed after review.";

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/actions",
            post_with(submit, |op| {
                op.summary("Change flags or move folder copies.")
                    .description(
                        "Starts a journaled flag change or move for up to 100 folder copies of the signed-in user. \
                         A move to another account copies the message there and keeps the source copy in that account's Trash. \
                         The response waits up to 8 seconds, so poll `GET /api/actions/{id}` while `state` is `running`. \
                         Returns 404 when a selected copy is gone and 409 for a reused `requestId`, a missing destination or a running action.",
                    )
            })
            .get_with(history, |op| {
                op.summary("List recent mail actions.")
                    .description(
                        "Returns the signed-in user's recent mail actions, newest first, including undo actions and archive batches. \
                         `limit` selects 1 to 100 entries and defaults to 50. \
                         Actions past their deadline are first finished as failed or uncertain.",
                    )
            }),
        )
        .api_route(
            "/api/actions/{id}",
            get_with(status, |op| {
                op.summary("Read the result of a mail action.")
                    .description(
                        "Returns the state, confirmed changes and failures of one mail action. \
                         Poll it while `state` is `running`. \
                         Returns 400 for an invalid ID and 404 when the action does not exist.",
                    )
            }),
        )
        .api_route(
            "/api/actions/{id}/undo",
            post_with(undo::undo, |op| {
                op.summary("Undo the confirmed changes of a mail action.")
                    .description(
                        "Starts a new action that reverses each confirmed change of a finished action. \
                         Flag changes return to the old value, and moved copies return to their old folder. \
                         Flag undo needs IMAP CONDSTORE on the server. \
                         Returns 404 for an unknown action and 409 when it is running, is an undo, has nothing to undo, or its messages changed.",
                    )
            }),
        )
        .api_route(
            "/api/triage",
            aide::axum::routing::post_with(triage::preview, |op| {
                op.summary("Review an Inbox day before archiving it.")
                    .description(
                        "Freezes a review of one Inbox day in `timeZone`, Europe/Copenhagen by default, without writing to the mail server. \
                         Flagged copies count as pinned, copies in accounts without an archive folder count as unavailable, and the rest form batches of 100. \
                         The review expires after 10 minutes until its first batch runs. \
                         Returns 400 for an invalid day, time zone or filter.",
                    )
            }),
        )
        .api_route(
            "/api/triage/{id}",
            get_with(triage::status, |op| {
                op.summary("Read an archive review and its batch results.")
                    .description(
                        "Returns the frozen scope, counts and batch outcomes of an Inbox archive review. \
                         `nextBatch` names the batch to run next, or is null when the review is finished or expired. \
                         Returns 404 when the review does not exist.",
                    )
            }),
        )
        .api_route(
            "/api/triage/{id}/batches",
            aide::axum::routing::post_with(triage::execute, |op| {
                op.summary("Confirm and execute the next reviewed archive batch.")
                    .description(
                        "Archives the batch that `batch` names, which must be the next unfinished batch. \
                         The first call confirms the review and extends its deadline to 24 hours. \
                         Copies that changed since the review are skipped, and a repeated batch number returns its progress. \
                         Returns 409 when another batch is next.",
                    )
                    .response_with::<410, ApiError, _>(|res| {
                        res.description("The archive review expired.")
                    })
            }),
        )
        .merge(transfer::routes())
}

/// What a mail action does to each copy.
///
/// - `read`, `unread`: set or clear the `\Seen` flag.
/// - `flag`, `unflag`: set or clear the `\Flagged` flag.
/// - `archive`, `trash`, `junk`: move to the account's folder with that role.
/// - `not-junk`: move to the account's Inbox.
/// - `move`: move to the folder that `folder` names.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MailActionKind {
    Read,
    Unread,
    Flag,
    Unflag,
    Archive,
    Trash,
    Junk,
    NotJunk,
    Move,
}

impl MailActionKind {
    fn flag(self) -> Option<(&'static str, bool)> {
        match self {
            Self::Read => Some(("\\Seen", true)),
            Self::Unread => Some(("\\Seen", false)),
            Self::Flag => Some(("\\Flagged", true)),
            Self::Unflag => Some(("\\Flagged", false)),
            _ => None,
        }
    }

    fn role(self) -> Option<&'static str> {
        match self {
            Self::Archive => Some("archive"),
            Self::Trash => Some("trash"),
            Self::Junk => Some("junk"),
            Self::NotJunk => Some("inbox"),
            _ => None,
        }
    }
}

/// A flag change or move for a set of folder copies.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MailActionRequest {
    /// Flag change, move, or move to a special folder.
    pub(crate) action: MailActionKind,
    /// IDs of the folder copies to change. Up to 100 per request.
    #[serde(rename = "placementIds")]
    pub(crate) message_ids: Vec<i64>,
    /// Destination folder name or wire path. Required for `move` and rejected for other actions.
    pub(crate) folder: Option<String>,
    /// Destination mail account for an explicit Move. For other actions, scopes the selected messages.
    pub(crate) mail_account_id: Option<i64>,
    /// Caller-generated UUID. Repeat it with the same body to read the same action.
    pub(crate) request_id: String,
}

/// The idempotency key for an undo.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MailActionUndoRequest {
    /// Caller-generated UUID. Repeat it to read the same undo action.
    pub(crate) request_id: String,
}

impl MailActionRequest {
    fn validate(mut self) -> Result<Self, ApiError> {
        if !(1..=100).contains(&self.message_ids.len())
            || self.message_ids.iter().any(|id| *id <= 0)
            || self.mail_account_id.is_some_and(|id| id <= 0)
        {
            return Err(bad("Select 1 to 100 valid messages."));
        }
        let valid_folder = self.folder.as_ref().is_some_and(|name| {
            (1..=512).contains(&name.chars().count()) && !name.chars().any(char::is_control)
        });
        if self.action == MailActionKind::Move && !valid_folder {
            return Err(bad("Choose a valid destination folder."));
        }
        if self.folder.is_some() && self.action != MailActionKind::Move {
            return Err(bad("A destination folder is only used for Move."));
        }
        self.request_id = uuid(&self.request_id, "A valid request ID is required.")?;
        let mut seen = HashSet::new();
        self.message_ids.retain(|id| seen.insert(*id));
        Ok(self)
    }
}

/// Where a folder copy was or is, with its flags.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailActionLocation {
    /// Account containing this placement.
    mail_account_id: i64,
    /// Local folder identifier.
    folder_id: i64,
    /// Folder display name.
    folder: String,
    /// IMAP UID namespace for this folder.
    uid_validity: u32,
    /// IMAP UID in that namespace.
    uid: u32,
    /// IMAP flags and keywords on the copy.
    flags: Vec<String>,
}

/// A change the mail server confirmed for one copy.
#[derive(Debug, Serialize, JsonSchema)]
struct MailActionChange {
    /// ID of the affected placement.
    #[serde(rename = "placementId")]
    id: i64,
    /// Location and flags before the action.
    before: MailActionLocation,
    /// Location and flags after the action.
    after: MailActionLocation,
}

/// Why a copy has no confirmed change.
///
/// - `failed`: the copy was not changed.
/// - `skipped`: the copy changed after review, so the action left it alone.
/// - `uncertain`: the server may have applied the change. Sync and review the copy.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailActionFailureStatus {
    Failed,
    Skipped,
    Uncertain,
}

/// A copy that the action did not change, or changed without confirmation.
#[derive(Debug, Serialize, JsonSchema)]
struct MailActionFailure {
    /// ID of the affected placement.
    #[serde(rename = "placementId")]
    id: i64,
    /// Reason, written for the user.
    error: String,
    /// Kind of failure.
    status: MailActionFailureStatus,
}

/// Progress of a mail action.
///
/// - `running`: the action has not finished.
/// - `done`: every copy has a confirmed change.
/// - `partial`: some copies changed and some did not.
/// - `failed`: no copy changed.
/// - `uncertain`: at least one copy has an unconfirmed outcome.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, JsonSchema, sqlx::Type)]
#[sqlx(rename_all = "lowercase")]
#[serde(rename_all = "lowercase")]
enum MailActionState {
    Running,
    Done,
    Partial,
    Failed,
    Uncertain,
}

/// The outcome of one mail action.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MailActionResult {
    /// Action UUID.
    id: String,
    /// Idempotency UUID from the request.
    request_id: String,
    /// Progress of the action.
    state: MailActionState,
    /// Placements with verified server state, including no-op requests.
    changes: Vec<MailActionChange>,
    /// Skipped, rejected or unconfirmed writes.
    failures: Vec<MailActionFailure>,
    /// First failure reason, or null when nothing failed.
    error: Option<String>,
    /// Action that this undo reverses. Present only on undo actions.
    #[serde(skip_serializing_if = "Option::is_none")]
    undo_of: Option<String>,
    /// Finished undo action that reversed every change, or null.
    undone_by: Option<String>,
}

/// Recent mail actions.
#[derive(Serialize, JsonSchema)]
pub(crate) struct MailActionHistory {
    /// Actions, newest first.
    actions: Vec<MailActionHistoryItem>,
}

/// A summary of one mail action.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailActionHistoryItem {
    /// Action UUID.
    id: String,
    /// What the action does.
    kind: MailActionKind,
    /// Progress of the action.
    state: MailActionState,
    /// First failure reason, or null.
    error: Option<String>,
    /// Start time in Unix milliseconds.
    created_at: i64,
    /// End time in Unix milliseconds, or null while running.
    finished_at: Option<i64>,
    /// Action that this undo reverses. Present only on undo actions.
    #[serde(skip_serializing_if = "Option::is_none")]
    undo_of: Option<String>,
    /// Finished undo action that reversed every change, or null.
    undone_by: Option<String>,
    /// Number of copies in the request.
    count: usize,
    /// Destination folder named in the request, such as a `move` target or an archive batch folder.
    folder: Option<String>,
}

/// Paging for the action history.
#[derive(Deserialize, JsonSchema)]
struct MailActionHistoryQuery {
    /// Most recent operations to return, from 1 to 100. Defaults to 50.
    limit: Option<u32>,
}

/// Path to a mail action or an archive review.
#[derive(Deserialize, JsonSchema)]
struct MailActionPath {
    /// Action or archive review UUID.
    id: String,
}

type ActionResource = Result<Path<MailActionPath>, PathRejection>;

impl MailActionPath {
    /// The ID in the path, still to check with `uuid`. A malformed path answers 400 with a
    /// `Problem`, like an invalid UUID, instead of axum's plain-text rejection.
    fn parse(path: ActionResource, message: &'static str) -> Result<String, ApiError> {
        path.map(|Path(path)| path.id).map_err(|_| bad(message))
    }
}

fn bad(message: &'static str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

fn uuid(value: &str, message: &'static str) -> Result<String, ApiError> {
    let id = Uuid::try_parse(value).map_err(|_| bad(message))?;
    if value.len() != 36 || id.is_nil() {
        return Err(bad(message));
    }
    Ok(id.hyphenated().to_string())
}

async fn submit(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    Body(input): Body<MailActionRequest>,
) -> Result<Json<MailActionResult>, ApiError> {
    Ok(Json(
        submit_destination_action(server, user, source, input).await?,
    ))
}

pub(crate) async fn submit_action(
    server: Server,
    user: i64,
    source: RequestSource,
    input: MailActionRequest,
) -> Result<MailActionResult, ApiError> {
    submit_with_scope(server, user, source, input, journal::AccountScope::Source).await
}

pub(crate) async fn submit_destination_action(
    server: Server,
    user: i64,
    source: RequestSource,
    input: MailActionRequest,
) -> Result<MailActionResult, ApiError> {
    submit_with_scope(
        server,
        user,
        source,
        input,
        journal::AccountScope::Destination,
    )
    .await
}

async fn submit_with_scope(
    server: Server,
    user: i64,
    source: RequestSource,
    input: MailActionRequest,
    scope: journal::AccountScope,
) -> Result<MailActionResult, ApiError> {
    rate_limit_for(
        &server.store,
        source,
        &format!("mail-actions-{user}"),
        180,
        60_000,
    )
    .await?;
    let input = input.validate()?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    journal::expire(db).await.map_err(ApiError::internal)?;
    let reservation = journal::reserve(db, &input, scope).await?;
    let id = start_action(server, user, db, reservation, input.action).await;
    load(db, &id).await
}

async fn start_action(
    server: Server,
    user: i64,
    db: &SqlitePool,
    reservation: Reservation,
    kind: MailActionKind,
) -> String {
    match reservation {
        Reservation::Existing(id) => id,
        Reservation::New { id, plans } => {
            // The action outlives the request that started it; its log lines keep the request's ID.
            let mut action = tokio::spawn(
                run(server, user, db.clone(), id.clone(), kind, plans).in_current_span(),
            );
            let _ = tokio::time::timeout(Duration::from_secs(8), &mut action).await;
            id
        }
    }
}

pub(crate) async fn undo_action(
    server: Server,
    user: i64,
    request_source: RequestSource,
    id: &str,
    input: MailActionUndoRequest,
) -> Result<MailActionResult, ApiError> {
    rate_limit_for(
        &server.store,
        request_source,
        &format!("mail-actions-{user}"),
        180,
        60_000,
    )
    .await?;
    let original = uuid(id, "A valid operation ID is required.")?;
    let key = uuid(&input.request_id, "A valid request ID is required.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    journal::expire(db).await.map_err(ApiError::internal)?;
    let (reservation, kind) = undo::reserve(db, &original, &key).await?;
    let id = start_action(server, user, db, reservation, kind).await;
    load(db, &id).await
}

async fn history(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<MailActionHistoryQuery>, QueryRejection>,
) -> Result<Json<MailActionHistory>, ApiError> {
    let Query(query) = query.map_err(|_| bad("Choose a limit between 1 and 100."))?;
    list_actions(&server, user, query.limit).await.map(Json)
}

pub(crate) async fn list_actions(
    server: &Server,
    user: i64,
    limit: Option<u32>,
) -> Result<MailActionHistory, ApiError> {
    let limit = limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(bad("Choose a limit between 1 and 100."));
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    journal::expire(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    Ok(MailActionHistory {
        actions: journal::history(&mailbox.db, limit)
            .await
            .map_err(ApiError::internal)?,
    })
}

async fn status(
    Actor(user): Actor,
    State(server): State<Server>,
    path: ActionResource,
) -> Result<Json<MailActionResult>, ApiError> {
    let id = MailActionPath::parse(path, "A valid operation ID is required.")?;
    get_action(&server, user, &id).await.map(Json)
}

pub(crate) async fn get_action(
    server: &Server,
    user: i64,
    id: &str,
) -> Result<MailActionResult, ApiError> {
    let id = uuid(id, "A valid operation ID is required.")?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    journal::expire(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    load(&mailbox.db, &id).await
}

async fn load(db: &SqlitePool, id: &str) -> Result<MailActionResult, ApiError> {
    journal::result(db, id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Mail action not found.".into()))
}

async fn run(
    server: Server,
    user: i64,
    db: SqlitePool,
    id: String,
    kind: MailActionKind,
    plans: Vec<Plan>,
) {
    let process = async {
        let mut groups = BTreeMap::<i64, Vec<Plan>>::new();
        let mut transfers = Vec::new();
        for plan in plans {
            if plan.transfer.is_some() {
                transfers.push(plan);
            } else {
                groups.entry(plan.source.service_id).or_default().push(plan);
            }
        }
        for (service_id, group) in groups {
            run_group(&server, user, &db, &id, kind, service_id, group).await?;
        }
        for plan in transfers {
            transfer::run(&server, user, &db, &id, &plan).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    if !matches!(
        tokio::time::timeout(ACTION_BUDGET, process).await,
        Ok(Ok(()))
    ) {
        tracing::warn!(user_id = user, action_id = id, "mail action interrupted");
    }
    if journal::finish(&db, &id).await.is_err() {
        tracing::warn!(
            user_id = user,
            action_id = id,
            "mail action finalization failed"
        );
    }
    if let Ok(accounts) = journal::reconciliation_accounts(&db, &id).await {
        for account in accounts {
            if sync::enqueue_service(&server.store, &server.queue, user, account)
                .await
                .is_err()
            {
                tracing::warn!(
                    user_id = user,
                    action_id = id,
                    "mail action reconciliation enqueue failed"
                );
            }
        }
    }
}

async fn wait_for_account_locks(
    store: &Store,
    user: i64,
    services: &[i64],
) -> Result<Option<Vec<File>>> {
    let _intents = services
        .iter()
        .map(|&service| imap::announce_waiter(store, user, service))
        .collect::<Result<Vec<_>>>()?;
    let acquire = async {
        loop {
            let mut guards = Vec::with_capacity(services.len());
            for &service in services {
                let Some(guard) = imap::try_service_lock(store, user, service)? else {
                    break;
                };
                guards.push(guard);
            }
            if guards.len() == services.len() {
                return Ok(Some(guards));
            }
            // A transfer must not hold one account while it waits on another.
            drop(guards);
            tokio::time::sleep(ACCOUNT_LOCK_RETRY).await;
        }
    };
    tokio::time::timeout(ACCOUNT_LOCK_WAIT, acquire)
        .await
        .unwrap_or(Ok(None))
}

async fn run_group(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    id: &str,
    kind: MailActionKind,
    service_id: i64,
    plans: Vec<Plan>,
) -> Result<()> {
    let Some(_guards) = wait_for_account_locks(&server.store, user, &[service_id]).await? else {
        return journal::fail_group(
            db,
            id,
            service_id,
            "The mail account is busy. Try again shortly.",
        )
        .await;
    };
    if !imap::active_user(&server.store, user).await? {
        return journal::fail_group(db, id, service_id, "The Postroom account is disabled.").await;
    }
    let mut current = Vec::with_capacity(plans.len());
    for plan in plans {
        if !journal::review_current(db, id, &plan).await? {
            reject_review(db, id, &plan, STALE_REVIEW).await?;
        } else {
            current.push(plan);
        }
    }
    if current.is_empty() {
        return Ok(());
    }
    let plans = current;
    let Some(service) = imap::service(db, service_id).await? else {
        return journal::fail_group(db, id, service_id, "The mail account was removed.").await;
    };
    if plans
        .iter()
        .any(|plan| plan.source.generation != service.generation)
    {
        return journal::fail_group(
            db,
            id,
            service_id,
            "The mail account changed. Refresh before trying again.",
        )
        .await;
    }
    let session = service.login(&server.store, user).await;
    let Ok(mut session) = session else {
        return journal::fail_group(db, id, service_id, "Could not connect to the mail server.")
            .await;
    };
    let move_supported = if plans.iter().any(|plan| plan.move_target().is_some()) {
        protocol::supports_move(&mut session).await
    } else {
        Ok(false)
    };
    let Ok(move_supported) = move_supported else {
        return journal::fail_group(
            db,
            id,
            service_id,
            "Could not verify the mail server's MOVE support.",
        )
        .await;
    };
    for plan in plans {
        match run_item(db, id, &plan, kind, move_supported, &mut session).await? {
            ItemOutcome::Done => {}
            ItemOutcome::Failed(error) => {
                journal::fail_item(db, id, plan.source.placement_id, error).await?;
            }
            ItemOutcome::Stale(error) => reject_review(db, id, &plan, error).await?,
            ItemOutcome::Stop(error) => {
                journal::fail_group(db, id, service_id, error).await?;
                break;
            }
        }
    }
    Ok(())
}

async fn reject_review(db: &SqlitePool, id: &str, plan: &Plan, error: &str) -> Result<()> {
    if matches!(plan.review, Some(journal::Review::Triage(_))) {
        journal::skip_item(db, id, plan.source.placement_id, error).await
    } else {
        journal::fail_item(db, id, plan.source.placement_id, error).await
    }
}

enum ItemOutcome {
    Done,
    Failed(&'static str),
    Stale(&'static str),
    Stop(&'static str),
}

async fn run_item(
    db: &SqlitePool,
    id: &str,
    plan: &Plan,
    kind: MailActionKind,
    move_supported: bool,
    session: &mut Session<impl Wire>,
) -> Result<ItemOutcome> {
    use ItemOutcome::{Done, Failed, Stale, Stop};
    let source = &plan.source;
    let target = plan.move_target();
    if let Some(target) = target {
        if !move_supported {
            return Ok(Failed("The mail server cannot confirm a safe IMAP MOVE."));
        }
        match transport::status_validity(session, &target.wire_name).await {
            Ok(validity) if validity == target.uid_validity => {}
            Ok(_) if plan.review.is_some() => return Ok(Stale(STALE_REVIEW)),
            Ok(_) => {
                return Ok(Failed(
                    "The destination folder changed. Synchronize before moving mail.",
                ));
            }
            Err(_) => return Ok(Stop("Could not verify the destination folder.")),
        }
    }
    let checked = matches!(plan.review, Some(journal::Review::Undo)) && kind.flag().is_some();
    let selection = if checked {
        protocol::select_condstore(session, &source.wire_name).await
    } else {
        transport::select(session, &source.wire_name).await
    };
    match selection {
        Ok(validity) if validity == source.uid_validity => {}
        Ok(_) if plan.review.is_some() => return Ok(Stale(STALE_REVIEW)),
        Ok(_) => {
            return Ok(Failed(
                "The source folder changed. Synchronize before changing mail.",
            ));
        }
        Err(_) if checked => {
            return Ok(Stop(
                "Could not select the folder for a conditional flag update.",
            ));
        }
        Err(_) => return Ok(Stop("Could not open the source folder for changes.")),
    }
    let observed = if checked {
        protocol::checked_flags(session, source.uid, source.uid_validity)
            .await
            .map(|found| found.map(|(flags, modseq)| (flags, Some(modseq))))
    } else {
        protocol::flags(session, source.uid, source.uid_validity)
            .await
            .map(|found| found.map(|flags| (flags, None)))
    };
    let (before_flags, modseq) = match observed {
        Ok(Some(found)) => found,
        Ok(None) if plan.review.is_some() => return Ok(Stale(STALE_REVIEW)),
        Ok(None) => return Ok(Failed("The message was removed from the mail server.")),
        Err(_) => return Ok(Stop("Could not verify the message on the mail server.")),
    };
    if plan.review.is_some() && before_flags != source.flags.0 {
        return Ok(Stale(STALE_REVIEW));
    }
    let before = source.place(before_flags);
    let flag_change = kind
        .flag()
        .filter(|(flag, add)| before.flags.iter().any(|value| value == flag) != *add);
    let writing = target.is_some() || flag_change.is_some();
    if writing && !journal::mark_writing(db, id, plan, &before).await? {
        if plan.review.is_some() {
            return Ok(Stale(STALE_REVIEW));
        }
        return Ok(Failed(
            "The cached message or folder changed. Refresh before trying again.",
        ));
    }

    let after = if let Some(target) = target {
        let Ok(uid) =
            protocol::move_message(session, source.uid, source.uid_validity, target).await
        else {
            journal::uncertain_item(db, id, source.placement_id,
                "The mail server did not confirm where the message moved. Synchronize and review its location.").await?;
            return Ok(Stop("An earlier move could not be confirmed."));
        };
        MailActionLocation {
            folder_id: target.id,
            folder: target.name.clone(),
            uid_validity: target.uid_validity,
            uid,
            ..before.clone()
        }
    } else if let Some((flag, add)) = flag_change {
        match protocol::store_flag(session, source.uid, source.uid_validity, flag, add, modseq)
            .await
        {
            Ok(Some(flags)) => MailActionLocation {
                flags,
                ..before.clone()
            },
            Ok(None) => {
                journal::reject_write(
                    db,
                    id,
                    source.placement_id,
                    if checked {
                        "The mail server rejected the conditional flag update."
                    } else {
                        "The mail server rejected the flag change."
                    },
                )
                .await?;
                return Ok(Done);
            }
            Err(_) => {
                journal::uncertain_item(db, id, source.placement_id,
                    "The mail server did not confirm the flag change. Synchronize and review the message.").await?;
                return Ok(Stop("An earlier flag change could not be confirmed."));
            }
        }
    } else {
        before.clone()
    };
    if !journal::save_change(db, id, plan, &before, &after, writing).await? {
        if writing {
            journal::uncertain_item(db, id, source.placement_id,
                "The mail server confirmed the change, but the cached location changed concurrently. Synchronize to refresh.").await?;
            return Ok(Stop("The local message cache changed during an action."));
        }
        return Ok(Failed(
            "The cached message or folder changed. Refresh before trying again.",
        ));
    }
    Ok(Done)
}
