use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{Session, audit, write_transaction},
    storage::token_digest,
};

use super::{TOKEN_PREFIX, oauth};

/// Cookie-authorized MCP access and personal token management.
pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/mcp/access",
            get_with(get_access, |op| {
                op.summary("Read MCP access.").description(
                    "Returns whether MCP (Model Context Protocol) clients can use the signed-in \
                     user's personal token and OAuth grants. Access is off by default.",
                )
            })
            .patch_with(set_access, |op| {
                op.summary("Turn MCP access on or off.")
                    .description(
                        "Pauses or resumes MCP access for the signed-in user. Pausing suspends \
                         the personal token and OAuth grants without revoking them. Turning access \
                         on needs a proof of identity from the last ten minutes \
                         (`POST /api/account/verify`); without one it returns 403 with the code \
                         `verification-required`. Returns 413 when the body exceeds 4 KiB.",
                    )
                    .response::<413, ApiError>()
            }),
        )
        .api_route(
            "/api/mcp/token",
            get_with(get_token, |op| {
                op.summary("Read personal token metadata.").description(
                    "Returns the scopes and use times of the signed-in user's personal MCP token, \
                     or null when none exists. The secret is never returned.",
                )
            })
            .post_with(issue_token, |op| {
                op.summary("Issue or replace the personal MCP token.")
                    .description(
                        "Creates a token with mail, calendar and contacts read scopes, plus the \
                         write scopes you enable, and replaces any earlier token at once. The \
                         response shows the secret only this one time. It needs a proof of \
                         identity from the last ten minutes (`POST /api/account/verify`). \
                         Returns 401 when the account is disabled or pending deletion, 403 with \
                         the code `verification-required` without a recent proof, and 413 when \
                         the body exceeds 4 KiB.",
                    )
                    .response::<413, ApiError>()
            })
            .delete_with(revoke_token, |op| {
                op.summary("Revoke the personal MCP token.").description(
                    "Deletes the signed-in user's personal token. MCP clients that use it lose \
                     access at once. revoked is false when no token existed.",
                )
            }),
        )
        .layer(DefaultBodyLimit::max(4096))
}

/// MCP access for the signed-in user. Disabled by default.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Access {
    /// Pausing access suspends existing tokens and grants without revoking them.
    enabled: bool,
}

/// Read the signed-in user's MCP access flag.
async fn get_access(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Access>, ApiError> {
    let enabled = sqlx::query_scalar("SELECT mcp_enabled FROM users WHERE id = ?")
        .bind(user)
        .fetch_one(&server.store.server)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(Access { enabled }))
}

/// Pause or resume MCP access for the signed-in user. Turning it on needs a recent proof of
/// identity.
async fn set_access(
    session: Session,
    State(server): State<Server>,
    Body(access): Body<Access>,
) -> Result<Json<Access>, ApiError> {
    let user = session.user_id();
    let mut tx = write_transaction(&server.store).await?;
    if access.enabled {
        let on: bool = sqlx::query_scalar("SELECT mcp_enabled FROM users WHERE id = ?")
            .bind(user)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
        if !on {
            session.require_recent_proof()?;
        }
    }
    let changed = sqlx::query("UPDATE users SET mcp_enabled = ? WHERE id = ? AND mcp_enabled != ?")
        .bind(access.enabled)
        .bind(user)
        .bind(access.enabled)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .rows_affected();
    if changed != 0 {
        let action = if access.enabled {
            "mcp.enable"
        } else {
            "mcp.disable"
        };
        audit(&mut tx, user, action, None, "").await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(access))
}

#[derive(FromRow)]
struct TokenRow {
    scopes: String,
    created_at: i64,
    last_used_at: Option<i64>,
}

/// Metadata of a personal MCP token. The secret is not included.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TokenMetadata {
    /// Granted scopes, such as `mail.read` and `mail.write`.
    scopes: Vec<String>,
    /// Unix time in milliseconds.
    created_at: i64,
    /// Unix time in milliseconds, or null until used.
    last_used_at: Option<i64>,
}

/// The signed-in user's personal MCP token.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct PersonalToken {
    /// Null when the user has no personal token.
    personal_token: Option<TokenMetadata>,
}

/// Read personal token metadata.
async fn get_token(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<PersonalToken>, ApiError> {
    let personal_token = sqlx::query_as::<_, TokenRow>(
        "SELECT scopes, created_at, last_used_at FROM personal_tokens WHERE user_id = ?",
    )
    .bind(user)
    .fetch_optional(&server.store.server)
    .await
    .map_err(ApiError::internal)?
    .map(|row| TokenMetadata {
        scopes: row
            .scopes
            .split_ascii_whitespace()
            .map(str::to_owned)
            .collect(),
        created_at: row.created_at,
        last_used_at: row.last_used_at,
    });
    Ok(Json(PersonalToken { personal_token }))
}

/// Send an empty object for mail, calendar and contacts read access only.
#[derive(Default, Deserialize, JsonSchema)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct IssueOptions {
    /// Allow mail changes such as moving messages and editing drafts.
    write: bool,
    /// Allow reviewed mail sends. Also enables mail changes.
    send: bool,
    /// Allow calendar changes.
    calendar_write: bool,
    /// Allow contact changes.
    contacts_write: bool,
}

/// A new personal MCP token.
#[derive(Serialize, JsonSchema)]
struct IssuedToken {
    /// Shown only once. Replaces the previous personal token immediately.
    token: String,
    /// Granted scopes.
    scopes: Vec<String>,
}

/// Issue or replace a personal token with mail, calendar and contacts read scopes.
/// Enable write scopes explicitly. This response reveals the token once. It needs a recent proof
/// of identity.
async fn issue_token(
    session: Session,
    State(server): State<Server>,
    Body(options): Body<IssueOptions>,
) -> Result<Json<IssuedToken>, ApiError> {
    session.require_recent_proof()?;
    let user = session.user_id();
    let scopes: Vec<_> = oauth::READ_SCOPES
        .iter()
        .copied()
        .chain(
            [
                (options.write || options.send, "mail.write"),
                (options.send, "mail.send"),
                (options.calendar_write, "calendar.write"),
                (options.contacts_write, "contacts.write"),
            ]
            .into_iter()
            .filter_map(|(enabled, scope)| enabled.then_some(scope)),
        )
        .collect();

    let token = format!(
        "{TOKEN_PREFIX}{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let mut tx = write_transaction(&server.store).await?;
    let inserted = sqlx::query(
        "INSERT INTO personal_tokens(user_id, token_digest, scopes, created_at)
         SELECT id, ?, ?, CAST(unixepoch('subsec') * 1000 AS INTEGER)
         FROM users WHERE id = ? AND disabled_at IS NULL AND purge_requested_at IS NULL
         ON CONFLICT(user_id) DO UPDATE SET token_digest = excluded.token_digest,
            scopes = excluded.scopes, created_at = excluded.created_at, last_used_at = NULL",
    )
    .bind(token_digest(&token))
    .bind(scopes.join(" "))
    .bind(user)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if inserted.rows_affected() == 0 {
        return Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "Sign in to continue.".into(),
        ));
    }
    audit(&mut tx, user, "token.create", None, &scopes.join(" ")).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(IssuedToken {
        token,
        scopes: scopes.into_iter().map(str::to_owned).collect(),
    }))
}

/// Result of a token revocation.
#[derive(Serialize, JsonSchema)]
struct Revoked {
    /// Whether a token existed before this request.
    revoked: bool,
}

/// Revoke the signed-in user's personal MCP token.
async fn revoke_token(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Revoked>, ApiError> {
    let mut tx = write_transaction(&server.store).await?;
    let revoked = sqlx::query("DELETE FROM personal_tokens WHERE user_id = ?")
        .bind(user)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .rows_affected()
        != 0;
    if revoked {
        audit(&mut tx, user, "token.revoke", None, "").await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Revoked { revoked }))
}
