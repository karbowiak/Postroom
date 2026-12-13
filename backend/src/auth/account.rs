use axum::{Json, extract::State};
use sqlx::FromRow;

use super::{session::Session, *};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/account",
            aide::axum::routing::get_with(profile, |op| {
                op.summary("Read the signed-in user's account.").description(
                    "Returns the user's identity, role, password change time, authenticator state and passkeys. \
                     The answer contains no secrets or key material.",
                )
            })
            .patch_with(update_name, |op| {
                op.summary("Change the display name.").description(
                    "Saves the trimmed name, which can be empty. \
                     Returns 400 for a name longer than 120 characters or with control characters.",
                )
            }),
        )
        .api_route(
            "/api/account/email",
            aide::axum::routing::put_with(change_email, |op| {
                op.summary("Change the sign-in email address.").description(
                    "Needs the current password. A change cancels a pending password reset \
                     and pending second-step sign-ins, and the audit log records it. \
                     Returns 400 for an invalid address, 403 for a wrong password, \
                     409 when another user has the address or the password changed meanwhile, \
                     and 429 after too many attempts.",
                )
            }),
        )
        .api_route(
            "/api/account/password",
            aide::axum::routing::put_with(change_password, |op| {
                op.summary("Change the password.").description(
                    "Needs the current password. The change ends every other session of the user \
                     and cancels a pending password reset and pending second-step sign-ins. \
                     Returns 400 for an invalid new password, 403 for a wrong current password, \
                     409 when the password changed meanwhile, and 429 after too many attempts.",
                )
            }),
        )
        .api_route(
            "/api/account/sessions",
            aide::axum::routing::get_with(sessions, |op| {
                op.summary("List the user's active sessions.").description(
                    "Returns each unexpired session with its browser user agent and times, \
                     most recently used first. `current` marks the session of the request.",
                )
            }),
        )
        .api_route(
            "/api/account/sessions/{id}",
            aide::axum::routing::delete_with(end_session, |op| {
                op.summary("End one session.").description(
                    "Signs out one session of the signed-in user. \
                     Ending the current session also expires its cookie. \
                     Returns 404 when the session does not exist or has ended.",
                )
            }),
        )
        .api_route(
            "/api/account/sessions/others",
            aide::axum::routing::post_with(end_other_sessions, |op| {
                op.summary("End all other sessions.").description(
                    "Signs out every session of the signed-in user except the current one \
                     and returns how many ended.",
                )
            }),
        )
}

#[derive(FromRow)]
struct AccountRow {
    email: String,
    name: String,
    role: Role,
    created_at: i64,
    password_changed_at: i64,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Authenticator state and number of unused recovery codes.
struct TotpStatus {
    /// Whether an authenticator protects sign-in.
    enabled: bool,
    /// When the authenticator was turned on, in Unix milliseconds.
    enabled_at: Option<i64>,
    /// Number of unused recovery codes.
    recovery_codes_left: u32,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// The signed-in user's account and sign-in methods.
struct Profile {
    /// Postroom user ID in decimal form.
    id: String,
    /// Sign-in email address.
    email: String,
    /// Display name. Empty when not set.
    name: String,
    /// Role on this server.
    role: Role,
    /// When the user registered, in Unix milliseconds.
    created_at: i64,
    /// When the password last changed, in Unix milliseconds.
    password_changed_at: i64,
    /// Whether a mail account is configured.
    mail_connected: bool,
    /// Authenticator state.
    totp: TotpStatus,
    /// Registered passkeys, oldest first.
    passkeys: Vec<passkeys::PasskeyStatus>,
}

async fn profile(State(state): State<Server>, session: Session) -> Result<Json<Profile>, ApiError> {
    let id = session.user_id();
    let row: AccountRow = sqlx::query_as(
        "SELECT email, name, role, created_at, password_changed_at FROM users
         WHERE id = ? AND disabled_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&state.store.server)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(unauthenticated)?;
    let factor = factors::status(&state.store, id).await?;
    Ok(Json(Profile {
        id: id.to_string(),
        email: row.email,
        name: row.name,
        role: row.role,
        created_at: row.created_at,
        password_changed_at: row.password_changed_at,
        mail_connected: mail_connected(&state.store, id).await?,
        totp: TotpStatus {
            enabled: factor.enabled_at.is_some(),
            enabled_at: factor.enabled_at,
            recovery_codes_left: factor.codes_left,
        },
        passkeys: passkeys::list(&state.store, id).await?,
    }))
}

/// A new display name.
#[derive(Deserialize, JsonSchema)]
struct NameChange {
    /// Display name, up to 120 UTF-16 code units.
    name: String,
}

async fn update_name(
    State(state): State<Server>,
    session: Session,
    Body(input): Body<NameChange>,
) -> Result<Json<Done>, ApiError> {
    let name = bounded_text(&input.name, 120, "Use a name with at most 120 characters.")?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    sqlx::query("UPDATE users SET name = ? WHERE id = ?")
        .bind(name)
        .bind(session.user_id())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

pub(super) async fn verified_hash(
    store: &Store,
    id: i64,
    password: String,
    incorrect: &str,
) -> Result<String, ApiError> {
    if password.is_empty() || password.encode_utf16().count() > PASSWORD_LIMIT {
        return Err(forbidden(incorrect));
    }
    let hash: String =
        sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ? AND disabled_at IS NULL")
            .bind(id)
            .fetch_optional(&store.server)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(unauthenticated)?;
    if !verify_password(password, hash.clone()).await? {
        return Err(forbidden(incorrect));
    }
    Ok(hash)
}

pub(super) async fn delete_pending_reset(
    db: &mut SqliteConnection,
    id: i64,
) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL")
        .bind(id)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(())
}

#[derive(Deserialize, JsonSchema)]
/// Change the email address used for sign-in.
struct EmailChange {
    /// New email address.
    email: String,
    /// Current password for confirmation.
    #[schemars(extend("writeOnly" = true))]
    password: String,
}

async fn change_email(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<EmailChange>,
) -> Result<Json<Email>, ApiError> {
    rate_limit(&state.store, source, "email-change", 10).await?;
    let email = validate_email(&input.email)?.to_owned();
    let id = session.user_id();
    let hash = verified_hash(
        &state.store,
        id,
        input.password,
        "Your password is not correct.",
    )
    .await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let old: String =
        sqlx::query_scalar("SELECT email FROM users WHERE id = ? AND password_hash = ?")
            .bind(id)
            .bind(&hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| conflict("Your password changed. Try again."))?;
    let duplicate: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email = ? AND id <> ?)")
            .bind(&email)
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    if duplicate {
        return Err(conflict("Another account already uses this email."));
    }
    if old != email {
        sqlx::query("UPDATE users SET email = ? WHERE id = ?")
            .bind(&email)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
        delete_pending_reset(&mut tx, id).await?;
        factors::invalidate_challenges(&mut tx, id).await?;
        audit(
            &mut tx,
            id,
            "account.email",
            Some(id),
            &format!("{old} → {email}"),
        )
        .await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Email { email }))
}

#[derive(Deserialize, JsonSchema)]
/// Change the password and end the user's other sessions.
struct PasswordChange {
    /// Current password for confirmation. The change fails without it.
    #[schemars(extend("writeOnly" = true))]
    current: Option<String>,
    /// Replacement password, 10 through 256 UTF-16 code units.
    #[schemars(extend("writeOnly" = true))]
    password: String,
}

async fn change_password(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<PasswordChange>,
) -> Result<Json<Done>, ApiError> {
    rate_limit(&state.store, source, "password-change", 10).await?;
    validate_password(&input.password)?;
    let id = session.user_id();
    let old_hash = verified_hash(
        &state.store,
        id,
        input.current.unwrap_or_default(),
        "Your current password is not correct.",
    )
    .await?;
    let hash = hash_password(input.password)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let updated = sqlx::query(
        "UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ? AND password_hash = ?",
    ).bind(hash).bind(now()).bind(id).bind(old_hash).execute(&mut *tx).await.map_err(ApiError::internal)?;
    if updated.rows_affected() == 0 {
        return Err(conflict("Your password changed. Try again."));
    }
    delete_pending_reset(&mut tx, id).await?;
    factors::invalidate_challenges(&mut tx, id).await?;
    sqlx::query("DELETE FROM sessions WHERE user_id = ? AND id <> ?")
        .bind(id)
        .bind(session.id())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    audit(&mut tx, id, "account.password", Some(id), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

#[derive(Serialize, JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
/// One of the user's active sessions. All timestamps are Unix milliseconds.
struct DeviceSession {
    /// Identifier used to end this session.
    id: String,
    /// Whether this session authenticated the request.
    current: bool,
    /// Browser user agent at sign-in, up to 400 characters.
    user_agent: String,
    /// When the session started.
    created_at: i64,
    /// Last recorded activity. Updates at most every five minutes.
    last_seen_at: i64,
    /// When the session expires.
    expires_at: i64,
}

async fn sessions(
    State(state): State<Server>,
    session: Session,
) -> Result<Json<Vec<DeviceSession>>, ApiError> {
    let devices = sqlx::query_as(
        "SELECT id, id = ? AS current, user_agent, created_at, last_seen_at, expires_at
         FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC, id",
    )
    .bind(session.id())
    .bind(session.user_id())
    .bind(now())
    .fetch_all(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(devices))
}

/// The result of ending sessions.
#[derive(Serialize, JsonSchema)]
struct Ended {
    /// Number of sessions revoked.
    ended: u64,
}

async fn end_session(
    State(state): State<Server>,
    session: Session,
    AuthPath(ResourceId { id }): AuthPath<ResourceId<String>>,
) -> Result<super::session::SessionReply<Ended>, ApiError> {
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let ended = sqlx::query("DELETE FROM sessions WHERE user_id = ? AND id = ? AND expires_at > ?")
        .bind(session.user_id())
        .bind(&id)
        .bind(now())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .rows_affected();
    if ended == 0 {
        return Err(not_found("That session has already ended."));
    }
    let body = Ended { ended };
    let response = if session.id() == id {
        super::session::with_cookie(super::session::expired_cookie()?, body)
    } else {
        super::session::without_cookie(body)
    };
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(response)
}

async fn end_other_sessions(
    State(state): State<Server>,
    session: Session,
) -> Result<Json<Ended>, ApiError> {
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let ended = sqlx::query("DELETE FROM sessions WHERE user_id = ? AND id <> ?")
        .bind(session.user_id())
        .bind(session.id())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .rows_affected();
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Ended { ended }))
}
