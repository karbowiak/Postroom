//! Signed-in account management. Remote checks run before taking a write lock.
use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with, put_with},
};
use axum::{
    Json,
    extract::{Path, State},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::RequestSource,
    dav,
    db::accounts::{self, Account, Kind, Security},
    imap::{self, FolderOverrides},
    live, outbox, sync,
};

mod edit;
mod presets;

use edit::{AccountInput, Prepared};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/accounts",
            get_with(list, |op| {
                op.summary("List connected accounts.").description(
                    "Returns the top-level accounts of the signed-in user. \
                     Each account lists its managed services in `children`. \
                     Responses never include passwords.",
                )
            })
            .post_with(create, |op| {
                op.summary("Add a connected account.").description(
                    "Creates a mail, CalDAV (calendar), CardDAV (contacts), Nextcloud or group account \
                     for the signed-in user. \
                     The server checks each supplied password with the provider before it saves the account. \
                     It then queues a refresh of each new service. \
                     Returns 400 for invalid input or a failed login, 409 for a duplicate login, \
                     429 after too many SMTP checks, and 502 when DAV discovery fails.",
                )
            }),
        )
        .api_route(
            "/api/accounts/{id}",
            put_with(update, |op| {
                op.summary("Replace the settings of an account.").description(
                    "Checks each supplied password with the provider, saves the settings and queues a refresh of each service. \
                     An omitted password stays only when the endpoint and username do not change. \
                     A changed endpoint or username clears the cached folders or collections. \
                     Returns 404 for an unknown account, and 409 for a Nextcloud service, a busy mail account or a concurrent change.",
                )
            })
            .delete_with(remove, |op| {
                op.summary("Remove an account and its services.").description(
                    "Deletes the account, its managed services and their cached local data. \
                     The data on the provider does not change. \
                     Returns 404 for an unknown account, and 409 for a Nextcloud service, \
                     a busy mail account or a change during removal.",
                )
            }),
        )
        .api_route(
            "/api/accounts/{id}/test",
            post_with(test, |op| {
                op.summary("Test the saved provider logins.").description(
                    "Signs in to each mail, CalDAV and CardDAV service of the account with the saved credentials. \
                     This operation changes no data. \
                     Returns 400 when a group has no services or a login fails, \
                     429 after too many SMTP checks, and 502 when DAV discovery fails.",
                )
            }),
        )
        .api_route(
            "/api/accounts/{id}/sync",
            post_with(sync_now, |op| {
                op.summary("Queue a refresh of an account.").description(
                    "Queues a background refresh of each mail, CalDAV and CardDAV service of the account. \
                     Only IMAP refreshes return job IDs. \
                     Returns 400 when the account has no services and 404 for an unknown account.",
                )
            }),
        )
        .merge(presets::routes())
}

/// The account in the signed-in user's database.
#[derive(Deserialize, JsonSchema)]
struct AccountPath {
    /// Account ID returned by the account list.
    id: i64,
}

/// Provider login information safe to display when editing a mail account.
#[derive(Serialize, JsonSchema)]
struct MailEndpoint {
    /// Host without a scheme or port.
    host: String,
    /// TCP port.
    port: u16,
    /// TLS connection mode.
    security: Security,
    /// Provider login name.
    username: String,
}

impl MailEndpoint {
    fn imap(a: &Account) -> Option<Self> {
        Some(Self {
            host: a.host.clone()?,
            port: a.port?,
            security: a.security?,
            username: a.username.clone()?,
        })
    }

    fn smtp(a: &Account) -> Option<Self> {
        Some(Self {
            host: a.smtp_host.clone()?,
            port: a.smtp_port?,
            security: a.smtp_security?,
            username: a.smtp_username.clone()?,
        })
    }
}

/// One account and the services it manages. Passwords are write-only.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct AccountView {
    /// Stable account ID within this mailbox.
    id: i64,
    /// Protocol or container type.
    #[serde(rename = "type")]
    kind: Kind,
    /// The group or Nextcloud account that owns this entry.
    parent_id: Option<i64>,
    /// Name to display in settings.
    label: String,
    /// Preset provider name, such as `icloud`, when the account came from a preset.
    provider: Option<String>,
    /// Sender address for mail.
    email: Option<String>,
    /// Installation or DAV endpoint URL.
    url: Option<String>,
    /// DAV login name.
    username: Option<String>,
    /// Incoming mail login.
    imap: Option<MailEndpoint>,
    /// Outgoing mail login, when enabled.
    smtp: Option<MailEndpoint>,
    /// User-selected IMAP paths for special roles.
    folders: Option<FolderOverrides>,
    /// Whether tags are mirrored as IMAP keywords.
    keyword_mirroring: bool,
    /// Seconds between refreshes, or null to inherit the default.
    sync_interval_seconds: Option<i64>,
    /// Most recent sync attempt, in Unix seconds.
    last_attempt_at: Option<i64>,
    /// Most recent successful sync, in Unix seconds.
    last_synced_at: Option<i64>,
    /// Safe explanation of a failed sync.
    last_error: Option<String>,
    /// Current IMAP watcher status, when fresh.
    idle_state: Option<String>,
    /// Revision of the provider login.
    generation: i64,
    /// Managed services, ordered by account ID.
    children: Vec<AccountView>,
}

impl AccountView {
    fn build(
        a: &Account,
        all: &[Account],
        folders: &std::collections::HashMap<i64, FolderOverrides>,
    ) -> Self {
        let children = all
            .iter()
            .filter(|c| c.parent_id == Some(a.id))
            .map(|child| Self::build(child, all, folders))
            .collect();
        Self {
            id: a.id,
            kind: a.kind,
            parent_id: a.parent_id,
            label: a.label.clone(),
            provider: a.provider.clone(),
            email: a.email.clone(),
            url: a.url.clone(),
            username: a.url.as_ref().and(a.username.clone()),
            imap: MailEndpoint::imap(a),
            smtp: MailEndpoint::smtp(a),
            folders: (a.kind == Kind::Mail)
                .then(|| folders.get(&a.id).cloned().unwrap_or_default()),
            keyword_mirroring: a.keyword_mirroring,
            sync_interval_seconds: a.sync_interval_seconds,
            last_attempt_at: a.last_attempt_at,
            last_synced_at: a.last_synced_at,
            last_error: a.last_error.clone(),
            idle_state: a.current_idle_state(),
            generation: a.generation,
            children,
        }
    }

    fn services(&self) -> Vec<&Self> {
        match self.kind {
            Kind::Group | Kind::Nextcloud => {
                self.children.iter().flat_map(Self::services).collect()
            }
            _ => vec![self],
        }
    }
}

async fn views(conn: &mut SqliteConnection, id: Option<i64>) -> Result<Vec<AccountView>, ApiError> {
    let all = accounts::list(conn).await.map_err(ApiError::internal)?;
    let overrides: Vec<(i64, sqlx::types::Json<FolderOverrides>)> = sqlx::query_as(
        "SELECT account_id,json_group_object(role_override,path) FROM folders
         WHERE role_override IN ('archive','drafts','junk','sent','trash') GROUP BY account_id",
    )
    .fetch_all(conn)
    .await
    .map_err(ApiError::internal)?;
    let folders = overrides
        .into_iter()
        .map(|(id, roles)| (id, roles.0))
        .collect();
    Ok(all
        .iter()
        .filter(|a| id.map_or(a.parent_id.is_none(), |id| a.id == id))
        .map(|a| AccountView::build(a, &all, &folders))
        .collect())
}

fn missing() -> ApiError {
    ApiError::not_found("Account not found.")
}

async fn view(conn: &mut SqliteConnection, id: i64) -> Result<AccountView, ApiError> {
    views(conn, Some(id)).await?.pop().ok_or_else(missing)
}

async fn list(
    Actor(user): Actor,
    State(state): State<Server>,
) -> Result<Json<Vec<AccountView>>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let result = views(&mut tx, None).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(result))
}

async fn create(
    Actor(user): Actor,
    source: RequestSource,
    State(state): State<Server>,
    Body(input): Body<AccountInput>,
) -> Result<Json<AccountView>, ApiError> {
    let plan = input.prepare(&state, user, source, None).await?;
    save(&state, user, plan, None).await.map(Json)
}

async fn update(
    Actor(user): Actor,
    source: RequestSource,
    State(state): State<Server>,
    Path(path): Path<AccountPath>,
    Body(input): Body<AccountInput>,
) -> Result<Json<AccountView>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let old = editable(
        &mut *mailbox.db.acquire().await.map_err(ApiError::internal)?,
        path.id,
    )
    .await?;
    let plan = input.prepare(&state, user, source, Some(&old)).await?;
    save(&state, user, plan, Some(&old)).await.map(Json)
}

async fn editable(conn: &mut SqliteConnection, id: i64) -> Result<Account, ApiError> {
    let account = accounts::get(conn, id)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(missing)?;
    if let Some(parent) = account.parent_id
        && accounts::get(conn, parent)
            .await
            .map_err(ApiError::internal)?
            .is_some_and(|p| p.kind == Kind::Nextcloud)
    {
        return Err(ApiError::conflict(
            "Edit the parent Nextcloud account to change its services.",
        ));
    }
    Ok(account)
}

async fn lock(state: &Server, user: i64, id: i64) -> Result<std::fs::File, ApiError> {
    imap::wait_service_lock(&state.store, user, id, imap::INTERACTIVE_LOCK_WAIT)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::conflict("The mail account is busy. Try again shortly."))
}

async fn save(
    state: &Server,
    user: i64,
    plan: Prepared,
    old: Option<&Account>,
) -> Result<AccountView, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let _guard = match old {
        Some(a) if a.kind == Kind::Mail => Some(lock(state, user, a.id).await?),
        _ => None,
    };
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    if let Some(parent) = plan.parent_id
        && !accounts::get(&mut tx, parent)
            .await
            .map_err(ApiError::internal)?
            .is_some_and(|p| p.kind == Kind::Group)
    {
        return Err(ApiError::bad("Choose an existing group as the parent."));
    }
    let id = plan
        .write(&mut tx, state, user, old, plan.parent_id)
        .await?;
    if !plan.children.is_empty() {
        let saved = accounts::list(&mut tx).await.map_err(ApiError::internal)?;
        for child in &plan.children {
            let previous = if old.is_some() {
                Some(
                    saved
                        .iter()
                        .find(|a| a.parent_id == Some(id) && a.kind == child.kind)
                        .ok_or_else(|| ApiError::conflict("The Nextcloud services changed."))?,
                )
            } else {
                None
            };
            child
                .write(&mut tx, state, user, previous, Some(id))
                .await?;
        }
    }
    let result = view(&mut tx, id).await?;
    live::publish(&mut *tx, live::Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    drop(_guard);
    // The scheduler also picks up due accounts if queuing fails after commit.
    if plan.kind != Kind::Group || !plan.children.is_empty() {
        for service in result.services() {
            if enqueue(state, user, service).await.is_err() {
                tracing::warn!(
                    account_id = service.id,
                    "Could not queue the account refresh"
                );
            }
        }
    }
    Ok(result)
}

/// Confirmation of account removal, including any managed services.
#[derive(Serialize, JsonSchema)]
struct Removed {
    /// ID of the root of the deleted subtree.
    id: i64,
}

async fn remove(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(path): Path<AccountPath>,
) -> Result<Json<Removed>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let before = view(
        &mut *mailbox.db.acquire().await.map_err(ApiError::internal)?,
        path.id,
    )
    .await?;
    let mut locks = Vec::new();
    for account in before
        .services()
        .into_iter()
        .filter(|a| a.kind == Kind::Mail)
    {
        locks.push(lock(&state, user, account.id).await?);
    }
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    editable(&mut tx, path.id).await?;
    let after = view(&mut tx, path.id).await?;
    let keys = |a: &AccountView| {
        a.services()
            .iter()
            .map(|s| (s.id, s.generation))
            .collect::<Vec<_>>()
    };
    if keys(&before) != keys(&after) {
        return Err(ApiError::conflict("Account changed during removal."));
    }
    accounts::delete(&mut tx, path.id)
        .await
        .map_err(ApiError::internal)?;
    live::publish(&mut *tx, live::Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Removed { id: path.id }))
}

/// The saved provider logins of the account passed the sign-in check.
#[derive(Serialize, JsonSchema)]
struct ConnectionTest {
    /// IDs of the mail and DAV services that passed the check.
    tested: Vec<i64>,
}

async fn test(
    Actor(user): Actor,
    source: RequestSource,
    State(state): State<Server>,
    Path(path): Path<AccountPath>,
) -> Result<Json<ConnectionTest>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let root = view(&mut tx, path.id).await?;
    let services = root.services();
    if services.is_empty() {
        return Err(ApiError::bad("This group has no connections."));
    }
    let mut rows = Vec::new();
    for service in services {
        rows.push(
            accounts::get(&mut tx, service.id)
                .await
                .map_err(ApiError::internal)?
                .ok_or_else(missing)?,
        );
    }
    tx.commit().await.map_err(ApiError::internal)?;
    if rows.iter().any(|a| a.smtp_host.is_some()) {
        outbox::settings::rate_limit_smtp(&state.store, source, user).await?;
    }
    let mut tested = Vec::new();
    for row in rows {
        edit::test_saved(&state.store, user, &row).await?;
        tested.push(row.id);
    }
    Ok(Json(ConnectionTest { tested }))
}

async fn enqueue(state: &Server, user: i64, service: &AccountView) -> anyhow::Result<Option<i64>> {
    if service.kind == Kind::Mail {
        return sync::enqueue_service(&state.store, &state.queue, user, service.id)
            .await
            .map(Some);
    }
    dav::enqueue_after_edit(
        &state.store,
        &state.queue,
        user,
        service.id,
        service.generation,
    )
    .await?;
    Ok(None)
}

/// Background refreshes requested for this account.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Queued {
    /// IDs of the mail, CalDAV and CardDAV services that the server queued.
    account_ids: Vec<i64>,
    /// Job IDs of the queued IMAP refreshes. Use them to follow progress.
    job_ids: Vec<i64>,
}

async fn sync_now(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(path): Path<AccountPath>,
) -> Result<Json<Queued>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let account = view(
        &mut *mailbox.db.acquire().await.map_err(ApiError::internal)?,
        path.id,
    )
    .await?;
    let mut queued = Queued {
        account_ids: vec![],
        job_ids: vec![],
    };
    for service in account.services() {
        if let Some(job) = enqueue(&state, user, service)
            .await
            .map_err(ApiError::internal)?
        {
            queued.job_ids.push(job);
        }
        queued.account_ids.push(service.id);
    }
    if queued.account_ids.is_empty() {
        return Err(ApiError::bad("This group has no services to sync."));
    }
    Ok(Json(queued))
}
