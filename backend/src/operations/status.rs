use aide::axum::ApiRouter;
use axum::{Json, extract::State, http::StatusCode};
use schemars::JsonSchema;
use serde::Serialize;
use sqlx::{FromRow, SqliteConnection};

use crate::{
    api::{Actor, ApiError, Server},
    auth,
    mail_grouped::VisibleMailSnapshot,
    search_ai,
};

use super::{RecentJob, StateCount, counts, recent_jobs};

mod mail;
#[cfg(test)]
mod tests;

const RECENT_LIMIT: i64 = 30;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/status",
        aide::axum::routing::get_with(status, |op| {
            op.summary("Read the workspace status.").description(
                "Returns the signed-in user's mail counts by account and folder, groupware services and collections, \
                 embedding progress, job queue counts, the 30 latest jobs and the MCP endpoint state. \
                 The server reads only local records and does not contact a provider. \
                 Returns 401 when the user is disabled or deleted.",
            )
        }),
    )
}

/// The protocol of a groupware service: `caldav` (calendars) or `carddav` (contacts).
#[derive(Clone, Copy, PartialEq, Eq, Serialize, sqlx::Type, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum GroupwareKind {
    Caldav,
    Carddav,
}

/// The refresh state of one CalDAV or CardDAV service.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct GroupwareServiceStatus {
    /// Account ID of the service.
    id: i64,
    /// Protocol of the service.
    kind: GroupwareKind,
    /// Account label.
    label: String,
    /// Parent account for a service configured through a Nextcloud connection.
    nextcloud_account_id: Option<i64>,
    /// Effective refresh interval after resolving the user's default. Zero disables periodic refresh.
    sync_interval_seconds: i64,
    /// Unix time in seconds of the most recent refresh attempt.
    last_attempt_at: Option<i64>,
    /// Unix time in seconds of the most recent successful refresh.
    last_synced_at: Option<i64>,
    /// Saved refresh deadline in Unix seconds, if set and enabled.
    next_sync_at: Option<i64>,
    /// Whether this service is due for refresh under the scheduler's current rules.
    refresh_due: bool,
    /// Whether the last recorded outcome was an error. Cached data can still be available.
    last_sync_failed: bool,
}

/// The refresh state of one calendar or address book.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct GroupwareCollectionStatus {
    /// Collection ID.
    id: i64,
    /// Account ID of the service that holds the collection.
    service_id: i64,
    /// Protocol of the service.
    kind: GroupwareKind,
    /// Collection display name.
    name: String,
    /// Whether Postroom can write to the collection.
    writable: bool,
    /// Unix time in seconds of the last successful collection refresh.
    last_synced_at: Option<i64>,
    /// Whether the last recorded refresh of the collection failed.
    last_sync_failed: bool,
}

/// The user's calendar and contacts settings that affect status views.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct GroupwareStatusPreferences {
    /// Calendar for new events, when set.
    default_calendar_id: Option<i64>,
    /// Address book for new contacts, when set.
    default_address_book_id: Option<i64>,
    /// Default refresh interval in minutes for services without their own interval.
    sync_interval_minutes: i64,
    /// Whether event views show maps.
    show_event_maps: bool,
}

/// Local CalDAV and CardDAV totals and refresh state.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct GroupwareStatus {
    /// Number of configured DAV services. Each Calendar or Contacts service counts separately.
    accounts: i64,
    /// Number of calendars.
    calendars: i64,
    /// Number of address books.
    address_books: i64,
    /// Number of stored calendar and contact items.
    objects: i64,
    /// At least one DAV service is configured.
    configured: bool,
    /// At least one CalDAV service is configured.
    calendar: bool,
    /// At least one CardDAV service is configured.
    contacts: bool,
    /// At least one service has a recorded successful refresh.
    ready: bool,
    /// The user's calendar and contacts settings.
    preferences: GroupwareStatusPreferences,
    /// Each CalDAV and CardDAV service, ordered by ID.
    services: Vec<GroupwareServiceStatus>,
    /// Each calendar and address book.
    collections: Vec<GroupwareCollectionStatus>,
}

impl GroupwareStatus {
    async fn read(db: &mut SqliteConnection) -> Result<Self, ApiError> {
        let calendar = crate::dav::preferences::read(db).await?;
        let preferences = GroupwareStatusPreferences {
            default_calendar_id: calendar.default_calendar,
            default_address_book_id: calendar.default_address_book,
            sync_interval_minutes: calendar.sync_interval_minutes,
            show_event_maps: calendar.event_maps,
        };
        let services: Vec<GroupwareServiceStatus> = sqlx::query_as(
            "WITH services AS (SELECT id,type AS kind,label,(SELECT id FROM accounts parent WHERE parent.id=child.parent_id AND parent.type='nextcloud') AS nextcloud_account_id,
                    coalesce(sync_interval_seconds,?) AS sync_interval_seconds,last_attempt_at,last_synced_at,
                    last_error IS NOT NULL AS last_sync_failed,next_sync_at AS due_at
                FROM accounts child WHERE type IN ('caldav','carddav'))
             SELECT *,CASE WHEN due_at>0 AND (sync_interval_seconds>0 OR last_attempt_at IS NULL) THEN due_at END AS next_sync_at,
                    due_at<=unixepoch() AND (sync_interval_seconds>0 OR last_attempt_at IS NULL OR due_at=-1) AS refresh_due
             FROM services ORDER BY id",
        )
        .bind(preferences.sync_interval_minutes * 60)
        .fetch_all(&mut *db)
        .await
        .map_err(ApiError::internal)?;
        let collections: Vec<GroupwareCollectionStatus> = sqlx::query_as(
            "SELECT c.id,c.account_id AS service_id,s.type AS kind,c.name,c.writable,c.last_synced_at,c.last_error IS NOT NULL AS last_sync_failed
             FROM collections c JOIN accounts s ON s.id=c.account_id ORDER BY s.type,c.name COLLATE NOCASE,c.id",
        )
        .fetch_all(&mut *db)
        .await
        .map_err(ApiError::internal)?;
        let objects = sqlx::query_scalar("SELECT count(*) FROM items")
            .fetch_one(&mut *db)
            .await
            .map_err(ApiError::internal)?;
        let calendars = collections
            .iter()
            .filter(|collection| collection.kind == GroupwareKind::Caldav)
            .count() as i64;
        Ok(Self {
            accounts: services.len() as i64,
            calendars,
            address_books: collections.len() as i64 - calendars,
            objects,
            configured: !services.is_empty(),
            calendar: services
                .iter()
                .any(|service| service.kind == GroupwareKind::Caldav),
            contacts: services
                .iter()
                .any(|service| service.kind == GroupwareKind::Carddav),
            ready: services
                .iter()
                .any(|service| service.last_synced_at.is_some()),
            preferences,
            services,
            collections,
        })
    }
}

/// The signed-in Postroom user.
#[derive(Serialize, FromRow, JsonSchema)]
struct WorkspaceAccount {
    /// Postroom user ID.
    id: i64,
    /// Sign-in email address.
    email: String,
    /// Display name. Empty when not set.
    name: String,
}

/// The MCP transport that the endpoint serves. Always `streamable_http` (MCP Streamable HTTP).
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum WorkspaceMcpTransport {
    StreamableHttp,
}

/// A way for an MCP client to authenticate: `oauth2_pkce` (OAuth 2 authorization code flow with
/// PKCE) or `personal_bearer_token` (a personal token from the MCP settings).
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum WorkspaceMcpAuthentication {
    Oauth2Pkce,
    PersonalBearerToken,
}

/// The MCP endpoint and the signed-in user's MCP access.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMcpStatus {
    /// Configured public endpoint. This status does not probe its reachability.
    url: String,
    /// Whether the signed-in user has enabled MCP access.
    enabled: bool,
    /// The transport of the endpoint.
    transport: WorkspaceMcpTransport,
    /// The supported ways to authenticate.
    authentication: [WorkspaceMcpAuthentication; 2],
    /// Whether the user has a personal token.
    personal_token_configured: bool,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Signed-in workspace health, local mailbox totals and recent background jobs.
pub(crate) struct UserStatus {
    /// Postroom server version.
    version: &'static str,
    /// The signed-in user.
    account: WorkspaceAccount,
    /// Server clock at the time of the answer.
    #[schemars(extend("format" = "date-time"))]
    server_time: String,
    /// Local mail totals, accounts and folders.
    mail: mail::MailStatus,
    /// Local calendar and contacts totals and services.
    groupware: GroupwareStatus,
    /// Semantic search embedding progress.
    embeddings: search_ai::EmbeddingStatus,
    /// Counts of the user's background jobs by state.
    queue: Vec<StateCount>,
    /// The latest 30 tenant jobs and their recorded queue state, without job arguments or errors.
    #[schemars(length(max = 30))]
    recent_jobs: Vec<RecentJob>,
    /// The MCP endpoint and the user's MCP access.
    mcp: WorkspaceMcpStatus,
}

#[derive(FromRow)]
struct AccountAccess {
    #[sqlx(flatten)]
    account: WorkspaceAccount,
    mcp_enabled: bool,
    personal_token_configured: bool,
}

async fn server_status(
    server: &Server,
    user: i64,
) -> Result<
    (
        WorkspaceAccount,
        WorkspaceMcpStatus,
        Vec<StateCount>,
        Vec<RecentJob>,
    ),
    ApiError,
> {
    let mut tx = server
        .store
        .server
        .begin()
        .await
        .map_err(ApiError::internal)?;
    let access: AccountAccess = sqlx::query_as(
        "SELECT u.id,u.email,u.name,u.mcp_enabled,
                EXISTS(SELECT 1 FROM personal_tokens t WHERE t.user_id=u.id) AS personal_token_configured
         FROM users u
         WHERE u.id=? AND u.disabled_at IS NULL AND u.purge_requested_at IS NULL",
    ).bind(user).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED,"Sign in to continue.".into()))?;
    let queue = counts(&mut *tx, user).await?;
    let recent = recent_jobs(&mut *tx, user, RECENT_LIMIT, None, false).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    let mcp = WorkspaceMcpStatus {
        url: format!("{}/mcp", auth::public_origin().map_err(ApiError::internal)?),
        enabled: access.mcp_enabled,
        transport: WorkspaceMcpTransport::StreamableHttp,
        authentication: [
            WorkspaceMcpAuthentication::Oauth2Pkce,
            WorkspaceMcpAuthentication::PersonalBearerToken,
        ],
        personal_token_configured: access.personal_token_configured,
    };
    Ok((access.account, mcp, queue, recent))
}

async fn mailbox_status(
    server: &Server,
    user: i64,
) -> Result<(mail::MailStatus, GroupwareStatus), ApiError> {
    let mut snapshot = VisibleMailSnapshot::open(&server.store, user)
        .await
        .map_err(ApiError::internal)?;
    let mail = mail::read(&mut snapshot)
        .await
        .map_err(ApiError::internal)?;
    let groupware = GroupwareStatus::read(&mut snapshot.db).await?;
    snapshot.finish().await.map_err(ApiError::internal)?;
    Ok((mail, groupware))
}

/// Fetch the signed-in user's workspace, mailbox, groupware and queue status from local records.
async fn status(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<UserStatus>, ApiError> {
    workspace_status(&server, user).await.map(Json)
}

pub(crate) async fn workspace_status(server: &Server, user: i64) -> Result<UserStatus, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let ((mail, groupware), embeddings, (account, mcp, queue, recent_jobs)) = tokio::try_join!(
        mailbox_status(server, user),
        async {
            search_ai::embedding_status(&mailbox.db)
                .await
                .map_err(ApiError::internal)
        },
        server_status(server, user),
    )?;
    Ok(UserStatus {
        version: env!("CARGO_PKG_VERSION"),
        account,
        server_time: jiff::Timestamp::now().to_string(),
        mail,
        groupware,
        embeddings,
        queue,
        recent_jobs,
        mcp,
    })
}
