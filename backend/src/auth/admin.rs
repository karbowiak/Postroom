use axum::{Json, extract::State};
use sqlx::FromRow;

use super::{session::Session, *};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/admin/audit",
            aide::axum::routing::get_with(audit_log, |op| {
                op.summary("Read the audit log.").description(
                    "Returns the 100 latest account and administration changes on the server, newest first. \
                     Only administrators can call this operation. Other users receive 403.",
                )
            }),
        )
        .api_route(
            "/api/admin/invites",
            aide::axum::routing::get_with(list_invites, |op| {
                op.summary("List invitations.").description(
                    "Returns up to 100 invitations, newest first: used ones, and unused ones \
                     that expired less than 30 days ago or are still open. \
                     Only administrators can call this operation.",
                )
            })
            .post_with(create_invite, |op| {
                op.summary("Create an invitation link.").description(
                    "Creates a single-use registration link with a role, an optional email address \
                     and a lifetime of 1 to 30 days. The link holds the token and appears only in this answer. \
                     Only administrators can call this operation. \
                     It needs a proof of identity from the last ten minutes (`POST /api/account/verify`); \
                     without one it returns 403 with the code `verification-required`. \
                     Returns 400 for an invalid email address, lifetime or note.",
                )
            }),
        )
        .api_route(
            "/api/admin/invites/{id}",
            aide::axum::routing::delete_with(revoke_invite, |op| {
                op.summary("Revoke an unused invitation.").description(
                    "Deletes the invitation so that its link stops working, and records the change in the audit log. \
                     Only administrators can call this operation. \
                     Returns 404 when the invitation does not exist or was used.",
                )
            }),
        )
        .api_route(
            "/api/admin/overview",
            aide::axum::routing::get_with(overview, |op| {
                op.summary("Read server totals.").description(
                    "Returns user counts, open invitations, running and queued River jobs, \
                     jobs finished in the last 24 hours and the registration policy. \
                     Only administrators can call this operation.",
                )
            }),
        )
        .api_route(
            "/api/admin/system",
            aide::axum::routing::get_with(system, |op| {
                op.summary("Read storage use by user.").description(
                    "Returns the server start time, the combined database size, and the message, \
                     account, item and storage counts of each user. \
                     Only administrators can call this operation. \
                     The server opens each user's database, so the answer can take a moment.",
                )
            }),
        )
        .api_route(
            "/api/admin/settings",
            aide::axum::routing::get_with(settings, |op| {
                op.summary("Read the registration policy.").description(
                    "Returns whether registration needs an invitation or is open. \
                     Only administrators can call this operation.",
                )
            })
            .put_with(set_settings, |op| {
                op.summary("Change the registration policy.").description(
                    "Saves `signup` and returns it. The audit log records each change of value. \
                     Only administrators can call this operation.",
                )
            }),
        )
        .api_route(
            "/api/admin/users",
            aide::axum::routing::get_with(users, |op| {
                op.summary("List users.").description(
                    "Returns every user that is not being deleted, oldest first, with sign-in method \
                     and session counts. Only administrators can call this operation.",
                )
            }),
        )
        .api_route(
            "/api/admin/users/{id}",
            aide::axum::routing::patch_with(update_user, |op| {
                op.summary("Change a user's role or access.").description(
                    "Sets the role, disables or enables the user, or both. \
                     Disabling ends the user's sessions, personal tokens, pending reset and second-step sign-ins. \
                     Only administrators can call this operation. \
                     A change of role or access needs a proof of identity from the last ten minutes \
                     (`POST /api/account/verify`); without one it returns 403 with the code \
                     `verification-required`. \
                     Returns 404 for an unknown user, and 409 when the change disables the caller \
                     or leaves no active administrator.",
                )
            })
            .delete_with(delete_user, |op| {
                op.summary("Delete a user and their data.").description(
                    "Disables the user at once, revokes all access and deletes the user's mailbox database. \
                     A repeated request for a user that is being deleted succeeds. \
                     Only administrators can call this operation. \
                     It needs a proof of identity from the last ten minutes (`POST /api/account/verify`); \
                     without one it returns 403 with the code `verification-required`. \
                     Returns 404 for an unknown user, and 409 for the caller or the last active administrator.",
                )
            }),
        )
        .api_route(
            "/api/admin/users/{id}/reset",
            aide::axum::routing::post_with(create_reset, |op| {
                op.summary("Create a password reset link for a user.").description(
                    "Replaces any pending reset of the user with a link that is valid for one day. \
                     The body is optional. `clearTwoStep` makes the reset also remove the authenticator. \
                     `revokeApps`, true unless the body sets it false, makes the reset also disconnect \
                     the user's apps: the personal MCP token and connected OAuth apps. \
                     The link holds the token and appears only in this answer. \
                     Only administrators can call this operation. \
                     It needs a proof of identity from the last ten minutes (`POST /api/account/verify`); \
                     without one it returns 403 with the code `verification-required`. \
                     Returns 404 for an unknown or disabled user.",
                )
            }),
        )
}

#[derive(aide::OperationIo)]
#[aide(input_with = "Session")]
struct Admin(Session);

impl FromRequestParts<Server> for Admin {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Server) -> Result<Self, ApiError> {
        let session = Session::from_request_parts(parts, state).await?;
        if session.role() != Role::Admin {
            return Err(forbidden("Administrators only."));
        }
        Ok(Self(session))
    }
}

impl Admin {
    fn user_id(&self) -> i64 {
        self.0.user_id()
    }

    async fn require_live(&self, db: &mut SqliteConnection) -> Result<(), ApiError> {
        if self.0.require_live(db).await? != Role::Admin {
            return Err(forbidden("Administrators only."));
        }
        Ok(())
    }

    /// Actions that hand over or take away access need a recent proof of identity.
    fn require_recent_proof(&self) -> Result<(), ApiError> {
        self.0.require_recent_proof()
    }
}

#[derive(Serialize, JsonSchema, FromRow)]
/// Administrative or account change recorded with the addresses in use at the time.
struct AuditEntry {
    /// Entry ID. Higher IDs are newer.
    id: i64,
    /// Email address of the user who made the change. Empty when unknown.
    actor_email: String,
    /// Change code, such as `invite.create`, `user.disable` or `account.email`.
    action: String,
    /// Email address of the affected user. Empty when the change has no target user.
    target_email: String,
    /// Short human-readable detail. Can be empty.
    detail: String,
    /// When the change happened, in Unix milliseconds.
    created_at: i64,
}

async fn audit_log(
    State(state): State<Server>,
    _: Admin,
) -> Result<Json<Vec<AuditEntry>>, ApiError> {
    let events = sqlx::query_as(
        "SELECT id, actor_email, action, target_email, detail, created_at
         FROM audit_log ORDER BY id DESC LIMIT 100",
    )
    .fetch_all(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(events))
}

#[derive(Serialize, Deserialize, JsonSchema)]
/// Server-wide registration policy.
struct Settings {
    /// Require invitations or allow open sign-up.
    signup: Signup,
}

async fn settings(State(state): State<Server>, _: Admin) -> Result<Json<Settings>, ApiError> {
    let signup = sqlx::query_scalar("SELECT signup FROM server_settings WHERE id = 1")
        .fetch_one(&state.store.server)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(Settings { signup }))
}

async fn set_settings(
    State(state): State<Server>,
    admin: Admin,
    Body(input): Body<Settings>,
) -> Result<Json<Settings>, ApiError> {
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    let result = sqlx::query("UPDATE server_settings SET signup = ? WHERE id = 1 AND signup <> ?")
        .bind(input.signup)
        .bind(input.signup)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if result.rows_affected() != 0 {
        let detail = match input.signup {
            Signup::Invite => "Invite only",
            Signup::Open => "Open sign-up",
        };
        audit(&mut tx, admin.user_id(), "signup.change", None, detail).await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(input))
}

/// An invitation without its token. All times are Unix milliseconds.
#[derive(Serialize, JsonSchema, FromRow)]
struct Invitation {
    /// Invitation ID, used to revoke it.
    id: String,
    /// The only email address that can redeem the invitation, or null for any address.
    email: Option<String>,
    /// Role that registration assigns.
    role: Role,
    /// Administrator note. Can be empty.
    note: String,
    /// When the invitation was created.
    created_at: i64,
    /// When the invitation link stops working.
    expires_at: i64,
    /// When a user registered with the invitation, or null when unused.
    used_at: Option<i64>,
    /// Current email address of the user who registered with it, when known.
    used_by_email: Option<String>,
}

async fn list_invites(
    State(state): State<Server>,
    _: Admin,
) -> Result<Json<Vec<Invitation>>, ApiError> {
    let invites = sqlx::query_as(
        "SELECT i.id, i.email, i.role, i.note, i.created_at, i.expires_at, i.used_at, a.email AS used_by_email
         FROM invites i LEFT JOIN users a ON i.used_by = a.id
         WHERE i.used_at IS NOT NULL OR i.expires_at > ?
         ORDER BY i.created_at DESC LIMIT 100",
    ).bind(now() - 30 * DAY).fetch_all(&state.store.server).await.map_err(ApiError::internal)?;
    Ok(Json(invites))
}

#[derive(Deserialize, JsonSchema)]
/// A single-use invitation to register on this server.
struct NewInvitation {
    /// Restrict redemption to this email address.
    email: Option<String>,
    /// Role to assign on registration. Defaults to user.
    role: Option<Role>,
    /// Lifetime in days, from 1 through 30. Defaults to 7.
    days: Option<i64>,
    /// Note for administrators, up to 200 UTF-16 code units.
    #[serde(default)]
    note: String,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// One-time invitation or password reset link.
struct EnrollmentLink {
    /// Full link including the token, shown only at creation.
    url: String,
    /// Expiration in Unix milliseconds.
    expires_at: i64,
}

fn enrollment_link(kind: &str, token: &str, expires_at: i64) -> Result<EnrollmentLink, ApiError> {
    let origin = &config().map_err(ApiError::internal)?.origin;
    Ok(EnrollmentLink {
        url: format!("{origin}/login?{kind}={token}"),
        expires_at,
    })
}

async fn create_invite(
    State(state): State<Server>,
    admin: Admin,
    Body(input): Body<NewInvitation>,
) -> Result<Json<EnrollmentLink>, ApiError> {
    // An invitation hands over an account, an administrator's included.
    admin.require_recent_proof()?;
    let email = input
        .email
        .as_deref()
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .map(validate_email)
        .transpose()?;
    let role = input.role.unwrap_or(Role::User);
    let days = input.days.unwrap_or(7);
    if !(1..=30).contains(&days) {
        return Err(invalid("Invitations expire in 1 to 30 days."));
    }
    let note = bounded_text(&input.note, 200, "Use a note with at most 200 characters.")?;
    let token = random_token().map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    let at = now();
    let expiry = at + days * DAY;
    sqlx::query(
        "INSERT INTO invites (id, token_digest, email, role, note, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(Uuid::new_v4().to_string()).bind(token_digest(&token)).bind(email).bind(role)
        .bind(note).bind(admin.user_id()).bind(at).bind(expiry).execute(&mut *tx).await.map_err(ApiError::internal)?;
    let role = match role {
        Role::Admin => "Administrator",
        Role::User => "Member",
    };
    let detail = format!("{} · {role}", email.unwrap_or("Anyone with the link"));
    audit(&mut tx, admin.user_id(), "invite.create", None, &detail).await?;
    let link = enrollment_link("invite", &token, expiry)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(link))
}

async fn revoke_invite(
    State(state): State<Server>,
    admin: Admin,
    AuthPath(ResourceId { id }): AuthPath<ResourceId<String>>,
) -> Result<Json<Done>, ApiError> {
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    let email: Option<Option<String>> =
        sqlx::query_scalar("DELETE FROM invites WHERE id = ? AND used_at IS NULL RETURNING email")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    let email = email.ok_or_else(|| not_found("Invite not found or already used."))?;
    audit(
        &mut tx,
        admin.user_id(),
        "invite.revoke",
        None,
        email.as_deref().unwrap_or("Anyone with the link"),
    )
    .await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

/// User totals. Users that are being deleted do not count.
#[derive(Serialize, JsonSchema, FromRow)]
struct UserCounts {
    /// All users.
    total: i64,
    /// Users that are not disabled.
    active: i64,
    /// Active administrators.
    admins: i64,
    /// Users with an authenticator.
    two_step: i64,
}

/// River job totals for the whole server.
#[derive(Serialize, JsonSchema, FromRow)]
struct QueueCounts {
    /// Jobs running now.
    running: i64,
    /// Jobs waiting to run or to retry.
    queued: i64,
    /// Jobs completed in the last 24 hours.
    done: i64,
    /// Jobs discarded in the last 24 hours.
    failed: i64,
}

#[derive(Serialize, JsonSchema)]
/// Server-wide user, invitation and River queue totals.
struct Overview {
    /// User totals.
    users: UserCounts,
    /// Unused invitations that have not expired.
    invites: i64,
    /// River job totals.
    queue: QueueCounts,
    /// Current registration policy.
    signup: Signup,
}

async fn overview(State(state): State<Server>, _: Admin) -> Result<Json<Overview>, ApiError> {
    let users = sqlx::query_as(
        "SELECT count(*) AS total, count(*) FILTER (WHERE disabled_at IS NULL) AS active,
           count(*) FILTER (WHERE role = 'admin' AND disabled_at IS NULL) AS admins,
           count(*) FILTER (WHERE totp_enabled_at IS NOT NULL) AS two_step
         FROM users WHERE purge_requested_at IS NULL",
    )
    .fetch_one(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    let invites =
        sqlx::query_scalar("SELECT count(*) FROM invites WHERE used_at IS NULL AND expires_at > ?")
            .bind(now())
            .fetch_one(&state.store.server)
            .await
            .map_err(ApiError::internal)?;
    let queue = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE state = 'running') AS running,
           count(*) FILTER (WHERE state IN ('available', 'pending', 'retryable', 'scheduled')) AS queued,
           count(*) FILTER (WHERE state = 'completed' AND finalized >= unixepoch() - 86400) AS done,
           count(*) FILTER (WHERE state = 'discarded' AND finalized >= unixepoch() - 86400) AS failed
         FROM (
           -- River keeps UTC date-time text, integer Unix seconds and real Julian days.
           SELECT state, unixepoch(finalized_at, CASE typeof(finalized_at)
               WHEN 'integer' THEN 'unixepoch' ELSE '+0 seconds' END) AS finalized
           FROM river_job
         )",
    ).fetch_one(&state.store.server).await.map_err(ApiError::internal)?;
    let signup = sqlx::query_scalar("SELECT signup FROM server_settings WHERE id = 1")
        .fetch_one(&state.store.server)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(Overview {
        users,
        invites,
        queue,
        signup,
    }))
}

/// What one user's database holds. All zero when the user has no mailbox yet.
#[derive(Default, FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Usage {
    /// Number of stored messages.
    messages: i64,
    /// Number of mail accounts.
    mail_accounts: i64,
    /// Number of CalDAV and CardDAV services.
    groupware_accounts: i64,
    /// Number of stored calendar and contact items.
    items: i64,
    /// Database file size in bytes.
    storage: i64,
}

/// One user and their storage use.
#[derive(Serialize, JsonSchema)]
struct UsageUser {
    /// Postroom user ID in decimal form.
    id: String,
    /// Sign-in email address.
    email: String,
    /// Display name. Empty when not set.
    name: String,
    /// Role on this server.
    role: Role,
    /// Whether the user is disabled.
    disabled: bool,
    #[serde(flatten)]
    usage: Usage,
}

/// Totals across all users.
#[derive(Serialize, JsonSchema)]
struct UsageTotals {
    /// Number of users, without users that are being deleted.
    users: usize,
    /// Number of stored messages.
    messages: i64,
    /// Number of mail, CalDAV and CardDAV accounts.
    accounts: i64,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Local storage and account counts visible to administrators.
struct InstanceUsage {
    /// When the server process started, in Unix seconds.
    started_at: i64,
    /// Combined size in bytes of the server database and every user database.
    database: i64,
    /// Totals across all users.
    totals: UsageTotals,
    /// Each user, oldest first.
    users: Vec<UsageUser>,
}

async fn system(State(state): State<Server>, _: Admin) -> Result<Json<InstanceUsage>, ApiError> {
    let accounts: Vec<(i64, String, String, Role, bool)> = sqlx::query_as(
        "SELECT id, email, name, role, disabled_at IS NOT NULL FROM users WHERE purge_requested_at IS NULL ORDER BY created_at, id",
    ).fetch_all(&state.store.server).await.map_err(ApiError::internal)?;
    let mut database: i64 = sqlx::query_scalar(
        "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
    )
    .fetch_one(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    let mut totals = UsageTotals {
        users: accounts.len(),
        messages: 0,
        accounts: 0,
    };
    let mut users = Vec::with_capacity(accounts.len());
    for (id, email, name, role, disabled) in accounts {
        let usage: Usage = if let Some(mailbox) = existing_mailbox(&state.store, id).await? {
            sqlx::query_as(
                "SELECT (SELECT count(*) FROM messages) AS messages,
                   (SELECT count(*) FROM accounts WHERE type='mail') AS mail_accounts,
                   (SELECT count(*) FROM accounts WHERE type IN ('caldav','carddav')) AS groupware_accounts,
                   (SELECT count(*) FROM items) AS items,
                   (SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()) AS storage",
            ).fetch_one(&mailbox.db).await.map_err(ApiError::internal)?
        } else {
            Usage::default()
        };
        database += usage.storage;
        totals.messages += usage.messages;
        totals.accounts += usage.mail_accounts + usage.groupware_accounts;
        users.push(UsageUser {
            id: id.to_string(),
            email,
            name,
            role,
            disabled,
            usage,
        });
    }
    Ok(Json(InstanceUsage {
        started_at: *crate::api::STARTED_AT,
        database,
        totals,
        users,
    }))
}

/// The stored facts of one user. All times are Unix milliseconds.
#[derive(Serialize, JsonSchema, FromRow)]
struct UserRow {
    #[serde(skip)]
    #[schemars(skip)]
    user_id: i64,
    /// Sign-in email address.
    email: String,
    /// Display name. Empty when not set.
    name: String,
    /// Role on this server.
    role: Role,
    /// When the user registered.
    created_at: i64,
    /// When the user was disabled, or null when active.
    disabled_at: Option<i64>,
    /// Whether the user has an authenticator.
    has_totp: bool,
    /// Number of registered passkeys.
    passkey_count: i64,
    /// Number of unexpired sessions.
    session_count: i64,
}

/// One user in the administration list.
#[derive(Serialize, JsonSchema)]
struct UserSummary {
    /// Postroom user ID in decimal form.
    id: String,
    #[serde(flatten)]
    row: UserRow,
    /// Whether the user has a mail account.
    mail_connected: bool,
}

async fn users(State(state): State<Server>, _: Admin) -> Result<Json<Vec<UserSummary>>, ApiError> {
    let cut = super::session::limits()
        .map_err(ApiError::internal)?
        .cutoffs(now());
    let rows: Vec<UserRow> = sqlx::query_as(concat!(
        "SELECT a.id AS user_id, a.email, a.name, a.role, a.created_at, a.disabled_at,
           a.totp_enabled_at IS NOT NULL AS has_totp,
           (SELECT count(*) FROM passkeys p WHERE p.user_id = a.id) AS passkey_count,
           (SELECT count(*) FROM sessions s WHERE s.user_id = a.id AND ",
        session_alive!(),
        ") AS session_count
         FROM users a WHERE a.purge_requested_at IS NULL ORDER BY a.created_at, a.id"
    ))
    .bind(cut.at)
    .bind(cut.idle)
    .bind(cut.age)
    .fetch_all(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    let mut users = Vec::with_capacity(rows.len());
    for row in rows {
        users.push(UserSummary {
            id: row.user_id.to_string(),
            mail_connected: mail_connected(&state.store, row.user_id).await?,
            row,
        });
    }
    Ok(Json(users))
}

#[derive(Deserialize, JsonSchema)]
/// Update the selected user's access. At least one administrator must remain active.
struct UserChange {
    /// New role on this server. Omit to keep the role.
    role: Option<Role>,
    /// Disable or enable the user. Disabling revokes the user's sessions and personal tokens.
    /// Omit to keep the state.
    disabled: Option<bool>,
}

async fn user_access(
    db: &mut SqliteConnection,
    id: i64,
) -> Result<Option<(Role, Option<i64>)>, ApiError> {
    sqlx::query_as(
        "SELECT role, disabled_at FROM users WHERE id = ? AND purge_requested_at IS NULL",
    )
    .bind(id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)
}

async fn require_another_admin(db: &mut SqliteConnection, id: i64) -> Result<(), ApiError> {
    let other_admin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL AND purge_requested_at IS NULL AND id <> ?)",
    ).bind(id).fetch_one(db).await.map_err(ApiError::internal)?;
    if !other_admin {
        return Err(conflict("Keep at least one active administrator."));
    }
    Ok(())
}

async fn update_user(
    State(state): State<Server>,
    admin: Admin,
    AuthPath(ResourceId { id }): AuthPath<ResourceId<i64>>,
    Body(input): Body<UserChange>,
) -> Result<Json<Done>, ApiError> {
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    let (old_role, old_disabled) = user_access(&mut tx, id)
        .await?
        .ok_or_else(|| not_found("User not found."))?;
    if id == admin.user_id() && input.disabled == Some(true) {
        return Err(conflict("You cannot disable your own account."));
    }
    let role = input.role.unwrap_or(old_role);
    let disabled = input.disabled.unwrap_or(old_disabled.is_some());
    if role != old_role || disabled != old_disabled.is_some() {
        admin.require_recent_proof()?;
    }
    if old_role == Role::Admin && old_disabled.is_none() && (role != Role::Admin || disabled) {
        require_another_admin(&mut tx, id).await?;
    }
    let disabled_at = disabled.then(|| old_disabled.unwrap_or_else(now));
    sqlx::query("UPDATE users SET role = ?, disabled_at = ? WHERE id = ?")
        .bind(role)
        .bind(disabled_at)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if role != old_role {
        let detail = match role {
            Role::Admin => "Administrator",
            Role::User => "Member",
        };
        audit(&mut tx, admin.user_id(), "user.role", Some(id), detail).await?;
    }
    if disabled_at != old_disabled {
        if disabled {
            sqlx::query("DELETE FROM sessions WHERE user_id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::internal)?;
            // Disabling disconnects the user's apps for good: enabling again must not bring back
            // a grant made before.
            super::revoke_apps(&mut tx, id).await?;
            super::account::delete_pending_reset(&mut tx, id).await?;
            factors::invalidate_challenges(&mut tx, id).await?;
        }
        let action = if disabled {
            "user.disable"
        } else {
            "user.enable"
        };
        audit(&mut tx, admin.user_id(), action, Some(id), "").await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

async fn delete_user(
    State(state): State<Server>,
    admin: Admin,
    AuthPath(ResourceId { id }): AuthPath<ResourceId<i64>>,
) -> Result<Json<Done>, ApiError> {
    admin.require_recent_proof()?;
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    if id == admin.user_id() {
        return Err(conflict("You cannot delete your own account here."));
    }
    if let Some((role, disabled_at)) = user_access(&mut tx, id).await? {
        if role == Role::Admin && disabled_at.is_none() {
            require_another_admin(&mut tx, id).await?;
        }
        audit(&mut tx, admin.user_id(), "user.delete", Some(id), "").await?;
        sqlx::query("UPDATE users SET disabled_at=coalesce(disabled_at, ?2), purge_requested_at=?2, pending_sign_in_session=NULL WHERE id=?1")
            .bind(id)
            .bind(now())
            .execute(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
        // Revoke access immediately, including while another process still holds a mailbox lease.
        for statement in [
            "DELETE FROM sessions WHERE user_id = ?",
            "DELETE FROM personal_tokens WHERE user_id = ?",
            "DELETE FROM oauth_grants WHERE user_id = ?",
            "DELETE FROM oauth_codes WHERE user_id = ?",
            "DELETE FROM job_runs WHERE user_id = ?",
            "DELETE FROM challenges WHERE user_id = ?",
        ] {
            sqlx::query(statement)
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::internal)?;
        }
    } else {
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND purge_requested_at IS NOT NULL)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        if !pending {
            return Err(not_found("User not found."));
        }
    }
    tx.commit().await.map_err(ApiError::internal)?;
    if state.store.purge_mailbox(id).await.is_err() {
        tracing::warn!(user_id = id, "Could not finish account cleanup");
    }
    Ok(Json(Done { ok: true }))
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Options applied when the user redeems a reset link.
struct ResetCreation {
    /// Remove the authenticator and invalidate all recovery codes on redemption.
    #[serde(default)]
    clear_two_step: bool,
    /// Also disconnect the user's apps on redemption: the personal MCP token, connected OAuth
    /// apps and their pending authorizations. Defaults to true.
    #[serde(default = "revoke_apps_by_default")]
    revoke_apps: bool,
}

fn revoke_apps_by_default() -> bool {
    true
}

async fn create_reset(
    State(state): State<Server>,
    admin: Admin,
    AuthPath(ResourceId { id }): AuthPath<ResourceId<i64>>,
    body: Option<OptionalBody<ResetCreation>>,
) -> Result<Json<EnrollmentLink>, ApiError> {
    admin.require_recent_proof()?;
    let (clear_two_step, revoke_apps) = body.map_or((false, true), |OptionalBody(input)| {
        (input.clear_two_step, input.revoke_apps)
    });
    let token = random_token().map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    admin.require_live(&mut tx).await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND purge_requested_at IS NULL)",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if !exists {
        return Err(not_found("Active user not found."));
    }
    super::account::delete_pending_reset(&mut tx, id).await?;
    let at = now();
    let expiry = at + DAY;
    sqlx::query(
        "INSERT INTO password_resets (token_digest, user_id, created_by, created_at, expires_at, clear_two_step, revoke_apps)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(token_digest(&token)).bind(id).bind(admin.user_id()).bind(at).bind(expiry).bind(clear_two_step).bind(revoke_apps)
        .execute(&mut *tx).await.map_err(ApiError::internal)?;
    let detail = [
        clear_two_step.then_some("Turns off two-step sign-in"),
        revoke_apps.then_some("Disconnects apps"),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ");
    audit(
        &mut tx,
        admin.user_id(),
        "user.reset-link",
        Some(id),
        &detail,
    )
    .await?;
    let link = enrollment_link("reset", &token, expiry)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(link))
}
