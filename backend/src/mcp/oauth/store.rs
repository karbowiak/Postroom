use aide::axum::{
    ApiRouter,
    routing::{delete_with, get_with},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use schemars::JsonSchema;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{FromRow, SqliteConnection, SqlitePool};
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Server},
    auth::{Session, audit, now, random_token},
    storage::token_digest,
};

use super::{
    ACCESS_PREFIX, CODE_PREFIX, OAuthError, REFRESH_PREFIX, RegisteredClient, TokenRequest,
    TokenResponse, normalize_scopes, scopes_are_subset, valid_secret,
};
use crate::mcp::transport::Credential;

const CODE_LIFETIME_MS: i64 = 120_000;
const ACCESS_LIFETIME: u32 = 3600;
const REFRESH_LIFETIME_MS: i64 = 30 * 86_400_000;
/// How long after its rotation a retired refresh token is only refused: a client that sends two
/// refreshes at once loses one of them. Presented later, it was copied, and its grant is revoked.
const REUSE_LEEWAY_MS: i64 = 30_000;

pub(super) fn settings_routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/mcp/grants",
            get_with(list_grants, |op| {
                op.summary("List connected MCP apps.").description(
                    "Returns the signed-in user's OAuth grants that have unexpired refresh \
                     tokens, latest expiry first.",
                )
            }),
        )
        .api_route(
            "/api/mcp/grants/{id}",
            delete_with(revoke_grant, |op| {
                op.summary("Disconnect an MCP app.").description(
                    "Deletes the grant with its access and refresh tokens, and records the \
                     revocation in the audit log. revoked is false when no grant matched. Returns \
                     400 for an invalid grant ID.",
                )
            }),
        )
}

pub(super) async fn insert_client(
    db: &SqlitePool,
    client: &RegisteredClient,
) -> Result<(), OAuthError> {
    let redirects = serde_json::to_string(&client.redirect_uris).map_err(OAuthError::internal)?;
    sqlx::query(
        "INSERT INTO oauth_clients(id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(&client.client_id)
    .bind(&client.client_name)
    .bind(redirects)
    .bind(now())
    .execute(db)
    .await
    .map_err(OAuthError::internal)?;
    Ok(())
}

pub(super) async fn client_name(
    db: &SqlitePool,
    id: &str,
    redirect: &str,
) -> Result<Option<String>, ApiError> {
    sqlx::query_scalar(
        "SELECT name FROM oauth_clients
         WHERE id = ? AND EXISTS (SELECT 1 FROM json_each(redirect_uris) WHERE value = ?)",
    )
    .bind(id)
    .bind(redirect)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)
}

pub(super) async fn mcp_enabled(db: &mut SqliteConnection, user: i64) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT mcp_enabled FROM users
         WHERE id = ? AND disabled_at IS NULL AND purge_requested_at IS NULL",
    )
    .bind(user)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)?
    .unwrap_or(false))
}

pub(super) struct NewCode<'a> {
    pub client: &'a str,
    pub redirect: &'a str,
    pub challenge: &'a str,
    pub resource: &'a str,
    pub scopes: &'a str,
}

pub(super) async fn issue_code(
    db: &SqlitePool,
    session: &Session,
    input: NewCode<'_>,
) -> Result<String, ApiError> {
    let code = format!(
        "{CODE_PREFIX}{}",
        random_token().map_err(ApiError::internal)?
    );
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    session.require_live(&mut tx).await?;
    if !mcp_enabled(&mut tx, session.user_id()).await? {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            crate::mcp::MCP_ACCESS_OFF.into(),
        ));
    }
    let at = now();
    sqlx::query("DELETE FROM oauth_codes WHERE expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query(
        "INSERT INTO oauth_codes(code_digest, client_id, user_id, redirect_uri, challenge, resource, scopes, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(token_digest(&code))
    .bind(input.client)
    .bind(session.user_id())
    .bind(input.redirect)
    .bind(input.challenge)
    .bind(input.resource)
    .bind(input.scopes)
    .bind(at + CODE_LIFETIME_MS)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    // The user connected an app: its name and what it may do, never the code.
    let name: String = sqlx::query_scalar("SELECT name FROM oauth_clients WHERE id = ?")
        .bind(input.client)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    audit(
        &mut tx,
        session.user_id(),
        "oauth.approve",
        None,
        &format!("{name} · {}", input.scopes),
    )
    .await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(code)
}

#[derive(FromRow)]
struct CodeGrant {
    user_id: i64,
    scopes: String,
    challenge: String,
}

pub(super) async fn exchange_code(
    db: &SqlitePool,
    client: &str,
    resource: &str,
    input: &TokenRequest,
) -> Result<TokenResponse, OAuthError> {
    let invalid = || OAuthError::bad("invalid_grant");
    let code = input
        .code
        .as_deref()
        .filter(|code| valid_secret(code, CODE_PREFIX))
        .ok_or_else(invalid)?;
    let redirect = input.redirect_uri.as_deref().ok_or_else(invalid)?;
    let verifier = input
        .code_verifier
        .as_deref()
        .filter(|verifier| {
            (43..=128).contains(&verifier.len())
                && verifier.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~')
                })
        })
        .ok_or_else(invalid)?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier));
    let digest = token_digest(code);
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(OAuthError::internal)?;
    let at = now();
    let grant: CodeGrant = sqlx::query_as(
        "SELECT user_id, scopes, challenge FROM oauth_codes
         WHERE code_digest = ? AND client_id = ? AND resource = ? AND redirect_uri = ? AND expires_at > ?",
    )
    .bind(&digest)
    .bind(client)
    .bind(resource)
    .bind(redirect)
    .bind(at)
    .fetch_optional(&mut *tx)
    .await
    .map_err(OAuthError::internal)?
    .ok_or_else(invalid)?;
    if !bool::from(grant.challenge.as_bytes().ct_eq(challenge.as_bytes())) {
        return Err(invalid());
    }
    if !mcp_enabled(&mut tx, grant.user_id).await? {
        return Err(OAuthError::mcp_disabled());
    }
    let redirect = Url::parse(redirect).map_err(OAuthError::internal)?;
    let redirect_host = &redirect[url::Position::BeforeHost..url::Position::AfterPort];
    let tokens = new_tokens(grant.scopes)?;
    sqlx::query("DELETE FROM oauth_codes WHERE code_digest = ?")
        .bind(digest)
        .execute(&mut *tx)
        .await
        .map_err(OAuthError::internal)?;
    sqlx::query("DELETE FROM oauth_grants WHERE refresh_expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await
        .map_err(OAuthError::internal)?;
    sqlx::query(
        "INSERT INTO oauth_grants(id, client_id, user_id, resource, scopes, redirect_host, created_at,
                                     access_digest, access_expires_at, refresh_digest, refresh_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(client)
    .bind(grant.user_id)
    .bind(resource)
    .bind(&tokens.scope)
    .bind(redirect_host)
    .bind(at)
    .bind(token_digest(&tokens.access_token))
    .bind(at + i64::from(ACCESS_LIFETIME) * 1000)
    .bind(token_digest(&tokens.refresh_token))
    .bind(at + REFRESH_LIFETIME_MS)
    .execute(&mut *tx)
    .await
    .map_err(OAuthError::internal)?;
    tx.commit().await.map_err(OAuthError::internal)?;
    Ok(tokens)
}

#[derive(FromRow)]
struct RefreshGrant {
    id: String,
    user_id: i64,
    scopes: String,
}

pub(super) async fn refresh(
    db: &SqlitePool,
    client: &str,
    resource: &str,
    input: &TokenRequest,
) -> Result<TokenResponse, OAuthError> {
    let invalid = || OAuthError::bad("invalid_grant");
    let refresh_token = input
        .refresh_token
        .as_deref()
        .filter(|token| valid_secret(token, REFRESH_PREFIX))
        .ok_or_else(invalid)?;
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(OAuthError::internal)?;
    let at = now();
    let digest = token_digest(refresh_token);
    let row: Option<RefreshGrant> = sqlx::query_as(
        "SELECT id, user_id, scopes FROM oauth_grants
         WHERE refresh_digest = ? AND client_id = ? AND resource = ? AND refresh_expires_at > ?",
    )
    .bind(&digest)
    .bind(client)
    .bind(resource)
    .bind(at)
    .fetch_optional(&mut *tx)
    .await
    .map_err(OAuthError::internal)?;
    let Some(row) = row else {
        revoke_on_reuse(&mut tx, &digest, client, at).await?;
        tx.commit().await.map_err(OAuthError::internal)?;
        return Err(invalid());
    };
    let scopes = match &input.scope {
        None => row.scopes,
        Some(requested) => normalize_scopes(requested.split_whitespace())
            .filter(|scopes| scopes_are_subset(scopes, &row.scopes))
            .ok_or_else(|| OAuthError::bad("invalid_scope"))?,
    };
    if !mcp_enabled(&mut tx, row.user_id).await? {
        return Err(OAuthError::mcp_disabled());
    }
    let new = new_tokens(scopes)?;
    // Keep the retired token's digest: presenting it again after the leeway revokes the grant.
    sqlx::query("DELETE FROM oauth_retired_refresh WHERE expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await
        .map_err(OAuthError::internal)?;
    sqlx::query(
        "INSERT INTO oauth_retired_refresh(refresh_digest, grant_id, retired_at, expires_at)
         SELECT refresh_digest, id, ?, refresh_expires_at FROM oauth_grants WHERE id = ?",
    )
    .bind(at)
    .bind(&row.id)
    .execute(&mut *tx)
    .await
    .map_err(OAuthError::internal)?;
    sqlx::query(
        "UPDATE oauth_grants SET scopes = ?, last_used_at = ?, access_digest = ?, access_expires_at = ?,
           refresh_digest = ?, refresh_expires_at = ? WHERE id = ?",
    )
    .bind(&new.scope)
    .bind(at)
    .bind(token_digest(&new.access_token))
    .bind(at + i64::from(ACCESS_LIFETIME) * 1000)
    .bind(token_digest(&new.refresh_token))
    .bind(at + REFRESH_LIFETIME_MS)
    .bind(row.id)
    .execute(&mut *tx)
    .await
    .map_err(OAuthError::internal)?;
    tx.commit().await.map_err(OAuthError::internal)?;
    Ok(new)
}

/// Revokes the grant whose rotation retired `digest`, when `client` presents it again after the
/// leeway: the client moved on to the new token, so this copy is someone else's (RFC 9700
/// §4.14.2). The current tokens die with the grant. The audit log names the app, never a token.
async fn revoke_on_reuse(
    db: &mut SqliteConnection,
    digest: &[u8],
    client: &str,
    at: i64,
) -> Result<(), OAuthError> {
    let retired: Option<(String, i64, i64)> = sqlx::query_as(
        "SELECT g.id, g.user_id, r.retired_at FROM oauth_retired_refresh r
         JOIN oauth_grants g ON g.id = r.grant_id
         WHERE r.refresh_digest = ? AND g.client_id = ? AND r.expires_at > ?",
    )
    .bind(digest)
    .bind(client)
    .bind(at)
    .fetch_optional(&mut *db)
    .await
    .map_err(OAuthError::internal)?;
    let Some((grant, user, retired_at)) = retired else {
        return Ok(());
    };
    if at - retired_at <= REUSE_LEEWAY_MS {
        return Ok(());
    }
    sqlx::query("DELETE FROM oauth_grants WHERE id = ?")
        .bind(&grant)
        .execute(&mut *db)
        .await
        .map_err(OAuthError::internal)?;
    let name: String = sqlx::query_scalar("SELECT name FROM oauth_clients WHERE id = ?")
        .bind(client)
        .fetch_one(&mut *db)
        .await
        .map_err(OAuthError::internal)?;
    tracing::warn!(user_id = user, "OAuth refresh token reused: grant revoked");
    audit(db, user, "oauth.refresh-reuse", None, &name).await?;
    Ok(())
}

fn new_tokens(scope: String) -> Result<TokenResponse, OAuthError> {
    Ok(TokenResponse {
        access_token: format!(
            "{ACCESS_PREFIX}{}",
            random_token().map_err(OAuthError::internal)?
        ),
        refresh_token: format!(
            "{REFRESH_PREFIX}{}",
            random_token().map_err(OAuthError::internal)?
        ),
        token_type: "Bearer",
        expires_in: ACCESS_LIFETIME,
        scope,
    })
}

pub(in crate::mcp) async fn access_credential(
    db: &SqlitePool,
    digest: &[u8],
    resource: &str,
) -> Result<Option<Credential>, sqlx::Error> {
    // This single statement orders the bearer check and last-use write against refresh and revocation.
    sqlx::query_as(
        "UPDATE oauth_grants
         SET last_used_at = CASE WHEN (SELECT mcp_enabled FROM users WHERE id = oauth_grants.user_id)
                                 THEN CAST(unixepoch('subsec') * 1000 AS INTEGER) ELSE last_used_at END
         WHERE access_digest = ? AND resource = ? AND access_expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)
           AND EXISTS(SELECT 1 FROM users WHERE id = oauth_grants.user_id AND disabled_at IS NULL AND purge_requested_at IS NULL)
         RETURNING user_id, scopes, (SELECT mcp_enabled FROM users WHERE id = oauth_grants.user_id) AS enabled",
    )
    .bind(digest)
    .bind(resource)
    .fetch_optional(db)
    .await
}

#[derive(FromRow)]
struct GrantRow {
    id: String,
    name: String,
    redirect_host: String,
    scopes: String,
    created_at: i64,
    last_used_at: Option<i64>,
    expires_at: i64,
}

/// An MCP app that the signed-in user connected through OAuth.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Grant {
    /// Identifier used when revoking this connection.
    id: String,
    /// Registered client name.
    name: String,
    /// Host and port of the approved redirect URI.
    redirect_host: String,
    /// Permissions the user granted.
    scopes: Vec<String>,
    /// Unix time in milliseconds.
    created_at: i64,
    /// Unix time in milliseconds, or null until used.
    last_used_at: Option<i64>,
    /// Refresh token expiry in Unix milliseconds.
    expires_at: i64,
}

/// Connected MCP apps.
#[derive(Serialize, JsonSchema)]
struct Grants {
    /// Connected apps with unexpired refresh tokens for the signed-in user.
    grants: Vec<Grant>,
}

async fn list_grants(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Grants>, ApiError> {
    let rows = sqlx::query_as::<_, GrantRow>(
        "SELECT g.id, c.name, g.redirect_host, g.scopes, g.created_at, g.last_used_at, g.refresh_expires_at AS expires_at
         FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
         WHERE g.user_id = ? AND g.refresh_expires_at > ? ORDER BY g.refresh_expires_at DESC, g.id",
    )
    .bind(user)
    .bind(now())
    .fetch_all(&server.store.server)
    .await
    .map_err(ApiError::internal)?;
    let grants = rows
        .into_iter()
        .map(|row| Grant {
            id: row.id,
            name: row.name,
            redirect_host: row.redirect_host,
            scopes: row.scopes.split_whitespace().map(str::to_owned).collect(),
            created_at: row.created_at,
            last_used_at: row.last_used_at,
            expires_at: row.expires_at,
        })
        .collect();
    Ok(Json(Grants { grants }))
}

/// Result of a grant revocation.
#[derive(Serialize, JsonSchema)]
struct RevokedGrant {
    /// Whether a grant of the signed-in user matched and was deleted.
    revoked: bool,
}

/// Path parameter for one grant.
#[derive(serde::Deserialize, JsonSchema)]
struct GrantPath {
    /// Grant UUID returned by the connected apps list.
    #[schemars(extend("format" = "uuid"))]
    id: String,
}

async fn revoke_grant(
    session: Session,
    State(server): State<Server>,
    Path(GrantPath { id }): Path<GrantPath>,
) -> Result<Json<RevokedGrant>, ApiError> {
    let id = Uuid::parse_str(&id)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Invalid grant ID.".into()))?;
    let mut tx = server
        .store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    session.require_live(&mut tx).await?;
    let client = sqlx::query_scalar::<_, String>(
        "DELETE FROM oauth_grants WHERE user_id = ? AND id = ? RETURNING client_id",
    )
    .bind(session.user_id())
    .bind(id.to_string())
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if let Some(client) = &client {
        audit_revocation(&mut tx, session.user_id(), client).await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(RevokedGrant {
        revoked: client.is_some(),
    }))
}

pub(super) async fn revoke_token(
    db: &SqlitePool,
    token: &str,
    client_id: Option<&str>,
) -> Result<(), ApiError> {
    let query = if valid_secret(token, ACCESS_PREFIX) {
        "DELETE FROM oauth_grants WHERE access_digest = ? AND (? IS NULL OR client_id = ?) RETURNING user_id, client_id"
    } else if valid_secret(token, REFRESH_PREFIX) {
        "DELETE FROM oauth_grants WHERE refresh_digest = ? AND (? IS NULL OR client_id = ?) RETURNING user_id, client_id"
    } else {
        return Ok(());
    };
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let grant = sqlx::query_as::<_, (i64, String)>(query)
        .bind(token_digest(token))
        .bind(client_id)
        .bind(client_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if let Some((user, client)) = grant {
        audit_revocation(&mut tx, user, &client).await?;
    }
    tx.commit().await.map_err(ApiError::internal)
}

async fn audit_revocation(
    db: &mut SqliteConnection,
    user: i64,
    client_id: &str,
) -> Result<(), ApiError> {
    let name: String = sqlx::query_scalar("SELECT name FROM oauth_clients WHERE id = ?")
        .bind(client_id)
        .fetch_one(&mut *db)
        .await
        .map_err(ApiError::internal)?;
    audit(db, user, "oauth.revoke", None, &name).await
}
