use axum::{
    Json,
    extract::State,
    http::HeaderValue,
    response::{IntoResponse, Response},
};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use sqlx::FromRow;

use super::*;

/// The session row matches the cookie token: its current token, or the previous one during the
/// rotation grace period. Binds the token digest twice, then the current time.
macro_rules! token_matches {
    () => {
        "(s.token_digest = ? OR (s.previous_digest = ? AND s.previous_expires_at > ?))"
    };
}

const ROTATION_GRACE: i64 = 60_000;
/// A session records its use at most this often, so a request seldom writes.
const ACTIVITY_INTERVAL: i64 = 300_000;
/// How long a proof of the user's identity lets the session make sensitive changes.
pub(super) const PROOF_WINDOW: i64 = 10 * 60_000;
const IDLE_DAYS: &str = "POSTROOM_SESSION_IDLE_DAYS";
const MAX_DAYS: &str = "POSTROOM_SESSION_MAX_DAYS";

/// How long a session lasts, in milliseconds. It ends after `idle` without a request
/// (`POSTROOM_SESSION_IDLE_DAYS`, 30 days), and `max` after the sign-in that made it
/// (`POSTROOM_SESSION_MAX_DAYS`, 180 days), whatever renewal does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Limits {
    pub idle: i64,
    pub max: i64,
}

/// The bounds of `session_alive!` at one moment: the time, and the oldest last use and sign-in
/// that still count.
pub(super) struct Cutoffs {
    pub at: i64,
    pub idle: i64,
    pub age: i64,
}

impl Limits {
    const DEFAULT: Self = Self {
        idle: 30 * DAY,
        max: 180 * DAY,
    };

    fn parse(idle: Option<&str>, max: Option<&str>) -> anyhow::Result<Self> {
        let days = |name: &str, raw: Option<&str>, default: i64| match raw.map(str::trim) {
            None | Some("") => Ok(default),
            Some(raw) => raw
                .parse::<i64>()
                .ok()
                .filter(|days| (1..=3650).contains(days))
                .map(|days| days * DAY)
                .ok_or_else(|| {
                    anyhow::anyhow!("{name} must be a whole number of days from 1 to 3650.")
                }),
        };
        Ok(Self {
            idle: days(IDLE_DAYS, idle, Self::DEFAULT.idle)?,
            max: days(MAX_DAYS, max, Self::DEFAULT.max)?,
        })
    }

    fn from_env() -> anyhow::Result<Self> {
        let read = |name: &str| match env::var(name) {
            Ok(value) => Ok(Some(value)),
            Err(env::VarError::NotPresent) => Ok(None),
            Err(error) => Err(anyhow::anyhow!("{name}: {error}")),
        };
        Self::parse(read(IDLE_DAYS)?.as_deref(), read(MAX_DAYS)?.as_deref())
    }

    pub fn cutoffs(&self, at: i64) -> Cutoffs {
        Cutoffs {
            at,
            idle: at - self.idle,
            age: at - self.max,
        }
    }

    /// When a session that started at `created` and was last used at `seen` ends.
    pub fn expiry(&self, created: i64, seen: i64) -> i64 {
        (created + self.max).min(seen + self.idle)
    }
}

/// The session limits of this process, read once from the environment.
pub(super) fn limits() -> anyhow::Result<Limits> {
    static LIMITS: OnceLock<Result<Limits, String>> = OnceLock::new();
    LIMITS
        .get_or_init(|| Limits::from_env().map_err(|error| error.to_string()))
        .clone()
        .map_err(|error| anyhow::anyhow!(error))
}

fn current_limits() -> Result<Limits, ApiError> {
    limits().map_err(ApiError::internal)
}

/// The reply to a proof of the user's identity.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct Verified {
    /// Until when the session can make sensitive changes, in Unix milliseconds: ten minutes from
    /// the proof.
    verified_until: i64,
}

/// Records a proof of the user's identity in the session. Sensitive changes need a proof from the
/// last ten minutes.
pub(super) async fn mark_verified(
    db: &mut SqliteConnection,
    session: &str,
    at: i64,
) -> Result<Verified, ApiError> {
    sqlx::query("UPDATE sessions SET verified_at = ? WHERE id = ?")
        .bind(at)
        .bind(session)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(Verified {
        verified_until: at + PROOF_WINDOW,
    })
}

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/auth/options",
            aide::axum::routing::get_with(options, |op| {
                op.summary("Read the registration options.").description(
                    "Tells a visitor whether the next registration creates the first administrator \
                     and whether open sign-up is on. This operation needs no authentication.",
                )
            }),
        )
        .api_route(
            "/api/auth/register",
            aide::axum::routing::post_with(register, |op| {
                op.summary("Register a user and sign in.").description(
                    "Creates a Postroom user and sets the session cookie. \
                     The first user becomes the administrator, and needs the server's setup code \
                     (`setupCode`), which the server prints in its log when it starts without users \
                     or takes from `POSTROOM_SETUP_CODE`. Later users need open sign-up \
                     or a valid invitation, which sets their role. \
                     The password needs at least 15 characters and must not be a common password. \
                     Returns 400 for an invalid email address or name, or a password that breaks \
                     this rule, with the reason, \
                     403 when the setup code is wrong, sign-up is closed or the invitation is invalid, \
                     409 when the email address is in use, and 429 after too many attempts.",
                )
            }),
        )
        .api_route(
            "/api/auth/login",
            aide::axum::routing::post_with(login, |op| {
                op.summary("Sign in with an email address and password.")
                    .description(
                        "Sets the session cookie and returns the email address. \
                         When the user has an authenticator, no session starts: the answer holds \
                         a `secondFactor` challenge for `POST /api/auth/second-factor`. \
                         Returns 400 for an empty email address or password, \
                         401 for wrong credentials or a disabled user, and 429 after too many attempts.",
                    )
                    .response::<401, ApiError>()
            }),
        )
        .api_route(
            "/api/auth/logout",
            aide::axum::routing::post_with(logout, |op| {
                op.summary("Sign out.").description(
                    "Ends the session of the request's cookie, if any, and expires the cookie. \
                     The request needs a matching `Origin` header but no valid session.",
                )
            }),
        )
        .api_route(
            "/api/auth/session",
            aide::axum::routing::get_with(session, |op| {
                op.summary("Read the current session.").description(
                    "Returns the signed-in user and the session expiry, or `user: null` \
                     when the cookie is missing or no longer valid. \
                     A session ends when it is unused for `POSTROOM_SESSION_IDLE_DAYS` \
                     or `POSTROOM_SESSION_MAX_DAYS` after its sign-in. \
                     This operation does not answer 401.",
                )
            }),
        )
        .api_route(
            "/api/auth/renew",
            aide::axum::routing::post_with(renew, |op| {
                op.summary("Renew the session cookie.").description(
                    "Replaces the session token when it is older than one day. \
                     A younger session keeps its cookie. \
                     A request that still carries the previous token during the one-minute grace period \
                     receives the same new token. Renewal does not extend the session: it ends after \
                     `POSTROOM_SESSION_IDLE_DAYS` without use (30 by default), and \
                     `POSTROOM_SESSION_MAX_DAYS` after its sign-in (180 by default). \
                     Returns 401 without a valid session.",
                )
            }),
        )
        .api_route(
            "/api/auth/invite",
            aide::axum::routing::get_with(invite_details, |op| {
                op.summary("Check an invitation link.").description(
                    "Returns whether the invitation token is valid, and the email address and role it sets. \
                     This operation needs no authentication. \
                     Returns 400 for a missing token and 429 after too many checks.",
                )
            }),
        )
        .api_route(
            "/api/auth/reset",
            aide::axum::routing::get_with(reset_details, |op| {
                op.summary("Check a password reset link.").description(
                    "Returns whether the reset token is valid, the email address of its user, \
                     whether redeeming it turns off two-step sign-in and disconnects the user's apps, \
                     and the fewest characters the new password needs. \
                     This operation needs no authentication. \
                     Returns 400 for a missing token and 429 after too many checks.",
                )
            })
            .post_with(reset_password, |op| {
                op.summary("Set a new password with a reset link.").description(
                    "Consumes the reset token, sets the new password and ends every session of the user. \
                     When the link says so, it also removes the authenticator and recovery codes, \
                     and disconnects the user's apps: the personal MCP token, connected OAuth apps \
                     and authorizations waiting for their code exchange. \
                     The new password needs at least 8 characters when the account keeps a passkey \
                     or two-step sign-in after the reset, else 15, and must not be a common password. \
                     Returns 400 for a password that breaks this rule, with the reason, \
                     403 for an expired or used link, and 429 after too many attempts.",
                )
            }),
        )
}

#[derive(FromRow)]
struct SessionRow {
    id: String,
    user_id: i64,
    email: String,
    name: String,
    role: Role,
    created_at: i64,
    last_seen_at: i64,
    expires_at: i64,
    verified_at: i64,
}

#[derive(aide::OperationIo)]
#[aide(input_with = "crate::api::Actor")]
pub(crate) struct Session {
    row: SessionRow,
    token: String,
}

impl Session {
    pub fn id(&self) -> &str {
        &self.row.id
    }

    pub fn user_id(&self) -> i64 {
        self.row.user_id
    }

    pub fn role(&self) -> Role {
        self.row.role
    }

    async fn lookup(store: &Store, headers: &HeaderMap) -> Result<Option<Self>, ApiError> {
        let Some(token) = cookie_token(headers) else {
            return Ok(None);
        };
        let at = now();
        let cut = current_limits()?.cutoffs(at);
        let row: Option<SessionRow> = sqlx::query_as(concat!(
            "SELECT s.id, s.user_id, a.email, a.name, a.role, s.created_at, s.last_seen_at,
                    s.expires_at, s.verified_at
             FROM sessions s JOIN users a ON a.id = s.user_id
             WHERE a.disabled_at IS NULL AND a.purge_requested_at IS NULL AND ",
            session_alive!(),
            " AND ",
            token_matches!()
        ))
        .bind(cut.at)
        .bind(cut.idle)
        .bind(cut.age)
        .bind(token_digest(&token))
        .bind(token_digest(&token))
        .bind(at)
        .fetch_optional(&store.server)
        .await
        .map_err(ApiError::internal)?;
        Ok(row.map(|row| Self { row, token }))
    }

    /// Records the session's use, at most every five minutes, and moves its expiry to the idle
    /// limit from now, never past the absolute limit from its sign-in.
    async fn touch(&mut self, store: &Store) {
        let at = now();
        if self.row.last_seen_at > at - ACTIVITY_INTERVAL {
            return;
        }
        let Ok(limits) = limits() else {
            return;
        };
        let expires = limits.expiry(self.row.created_at, at);
        match sqlx::query(
            "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND last_seen_at <= ?",
        )
        .bind(at)
        .bind(expires)
        .bind(self.id())
        .bind(at - ACTIVITY_INTERVAL)
        .execute(&store.server)
        .await
        {
            Ok(_) => {
                self.row.last_seen_at = at;
                self.row.expires_at = expires;
            }
            Err(error) => {
                tracing::warn!(
                    failure = %crate::logging::Failure::of_value(&error),
                    "Could not update session activity"
                );
            }
        }
    }

    /// When the session ends if it is not used again.
    fn expires_at(&self, limits: Limits) -> i64 {
        self.row
            .expires_at
            .min(limits.expiry(self.row.created_at, self.row.last_seen_at))
    }

    /// Whether the user proved who they are in this session within the last ten minutes.
    pub(crate) fn recently_verified(&self) -> bool {
        self.row.verified_at > now() - PROOF_WINDOW
    }

    /// Refuses a sensitive change until the user proves who they are again: 403 with the code
    /// `verification-required`. Signing in counts as a proof, and so does
    /// `POST /api/account/verify` or `POST /api/account/verify/passkey`.
    pub(crate) fn require_recent_proof(&self) -> Result<(), ApiError> {
        if self.recently_verified() {
            Ok(())
        } else {
            Err(ApiError::verification_required())
        }
    }

    pub async fn require_live(&self, db: &mut SqliteConnection) -> Result<Role, ApiError> {
        let at = now();
        let cut = current_limits()?.cutoffs(at);
        let digest = token_digest(&self.token);
        sqlx::query_scalar(concat!(
            "SELECT a.role FROM sessions s JOIN users a ON a.id = s.user_id
             WHERE s.id = ? AND a.disabled_at IS NULL AND a.purge_requested_at IS NULL AND ",
            session_alive!(),
            " AND ",
            token_matches!()
        ))
        .bind(self.id())
        .bind(cut.at)
        .bind(cut.idle)
        .bind(cut.age)
        .bind(&digest)
        .bind(&digest)
        .bind(at)
        .fetch_optional(db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(unauthenticated)
    }
}

fn reads(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

impl FromRequestParts<Server> for Session {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Server) -> Result<Self, ApiError> {
        if !reads(&parts.method) {
            require_origin(&parts.headers)?;
        }
        let mut session = Self::lookup(&state.store, &parts.headers)
            .await?
            .ok_or_else(unauthenticated)?;
        session.touch(&state.store).await;
        Ok(session)
    }
}

/// Identify an authenticated application session independently of any Authorization header.
pub async fn identify(
    store: &Store,
    headers: &HeaderMap,
    method: &Method,
) -> Result<Option<i64>, ApiError> {
    Ok(current_session(store, headers, method)
        .await?
        .map(|session| session.user_id()))
}

/// The session of the request's cookie, when it is valid, as `identify` finds it.
pub(crate) async fn current_session(
    store: &Store,
    headers: &HeaderMap,
    method: &Method,
) -> Result<Option<Session>, ApiError> {
    let Some(mut session) = Session::lookup(store, headers).await? else {
        return Ok(None);
    };
    if !reads(method) {
        require_origin(headers)?;
    }
    session.touch(store).await;
    Ok(Some(session))
}

/// Authorize the upgrade using the cookie, then keep the stable session ID for rechecks.
pub(crate) async fn identify_live(
    store: &Store,
    headers: &HeaderMap,
) -> Result<Option<(i64, String)>, ApiError> {
    require_origin(headers)?;
    let Some(mut session) = Session::lookup(store, headers).await? else {
        return Ok(None);
    };
    session.touch(store).await;
    Ok(Some((session.user_id(), session.row.id)))
}

pub(crate) async fn live_session_active(
    store: &Store,
    user: i64,
    session_id: &str,
) -> Result<bool, ApiError> {
    let cut = current_limits()?.cutoffs(now());
    sqlx::query_scalar(concat!(
        "SELECT EXISTS(SELECT 1 FROM sessions s JOIN users a ON a.id = s.user_id
                       WHERE s.id = ? AND s.user_id = ? AND a.disabled_at IS NULL
                         AND a.purge_requested_at IS NULL AND ",
        session_alive!(),
        ")"
    ))
    .bind(session_id)
    .bind(user)
    .bind(cut.at)
    .bind(cut.idle)
    .bind(cut.age)
    .fetch_one(&store.server)
    .await
    .map_err(ApiError::internal)
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let mut matched = None;
    for value in headers.get_all(header::COOKIE) {
        for entry in value.to_str().ok()?.split(';') {
            let Some((name, token)) = entry.trim().split_once('=') else {
                continue;
            };
            if name == COOKIE_NAME {
                if matched.is_some() || !valid_cookie_token(token) {
                    return None;
                }
                matched = Some(token.to_owned());
            }
        }
    }
    matched
}

fn valid_cookie_token(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn session_cookie(token: &str, max_age: i64) -> Result<HeaderValue, ApiError> {
    let secure = if config().map_err(ApiError::internal)?.secure {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!(
        "{COOKIE_NAME}={token}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}"
    ))
    .map_err(ApiError::internal)
}

pub(super) fn expired_cookie() -> Result<HeaderValue, ApiError> {
    session_cookie("", 0)
}

/// A JSON response that can set or expire the session cookie.
#[derive(aide::OperationIo)]
#[aide(output_with = "Json<T>", json_schema)]
pub(super) struct SessionReply<T>(Option<HeaderValue>, T);

impl<T: Serialize> IntoResponse for SessionReply<T> {
    fn into_response(self) -> Response {
        let mut response = Json(self.1).into_response();
        if let Some(cookie) = self.0 {
            response.headers_mut().insert(header::SET_COOKIE, cookie);
        }
        response
    }
}

pub(super) fn with_cookie<T>(cookie: HeaderValue, body: T) -> SessionReply<T> {
    SessionReply(Some(cookie), body)
}

pub(super) fn without_cookie<T>(body: T) -> SessionReply<T> {
    SessionReply(None, body)
}

async fn drop_cookie_session(
    db: &mut SqliteConnection,
    headers: &HeaderMap,
) -> Result<(), ApiError> {
    if let Some(token) = cookie_token(headers) {
        let digest = token_digest(&token);
        sqlx::query("DELETE FROM sessions WHERE token_digest = ? OR (previous_digest = ? AND previous_expires_at > ?)")
            .bind(&digest).bind(&digest).bind(now()).execute(db).await.map_err(ApiError::internal)?;
    }
    Ok(())
}

pub(super) async fn start(
    db: &mut SqliteConnection,
    user: i64,
    headers: &HeaderMap,
    at: i64,
) -> Result<HeaderValue, ApiError> {
    let token = random_token().map_err(ApiError::internal)?;
    let id = Uuid::new_v4().to_string();
    let user_agent: String = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .chars()
        .take(400)
        .collect();
    drop_cookie_session(db, headers).await?;
    let limits = current_limits()?;
    // Signing in proves who the user is, so the new session starts verified.
    sqlx::query(
        "INSERT INTO sessions
         (id, user_id, token_digest, created_at, rotated_at, last_seen_at, expires_at, verified_at, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(user)
    .bind(token_digest(&token))
    .bind(at)
    .bind(at)
    .bind(at)
    .bind(limits.expiry(at, at))
    .bind(at)
    .bind(user_agent)
    .execute(&mut *db)
    .await
    .map_err(ApiError::internal)?;
    lifecycle::record_sign_in(db, user, &id).await?;
    // The cookie lasts until the absolute limit; the server ends an idle session sooner.
    session_cookie(&token, limits.max / 1000)
}

#[derive(Serialize, JsonSchema)]
/// Registration options available to a visitor.
struct Options {
    /// The first registration creates the server administrator.
    setup: bool,
    /// Anyone with an email address can register.
    signup: bool,
}

async fn options(State(state): State<Server>) -> Result<Json<Options>, ApiError> {
    let (setup, signup) = sqlx::query_as(
        "SELECT NOT EXISTS(SELECT 1 FROM users), signup = 'open' FROM server_settings WHERE id = 1",
    )
    .fetch_one(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(Options { setup, signup }))
}

#[derive(Deserialize, JsonSchema)]
/// Register a new Postroom user and start their first session.
struct Registration {
    /// Email address used for sign-in.
    email: String,
    /// New password: 15 to 1,024 characters (Unicode code points), not on the list of common
    /// passwords.
    #[schemars(extend("writeOnly" = true))]
    password: String,
    /// Optional display name, up to 120 UTF-16 code units.
    #[serde(default)]
    name: String,
    /// Single-use invitation token.
    invite: Option<String>,
    /// The server's setup code, which the first registration (the administrator) needs. The
    /// server prints it in its log when it starts without users, unless `POSTROOM_SETUP_CODE`
    /// set it. Spaces, hyphens and letter case do not matter.
    #[serde(default, rename = "setupCode")]
    #[schemars(extend("writeOnly" = true))]
    setup_code: Option<String>,
}

#[derive(FromRow)]
struct Invite {
    email: Option<String>,
    role: Role,
}

async fn find_invite(
    db: &mut SqliteConnection,
    token: &str,
    at: i64,
) -> sqlx::Result<Option<Invite>> {
    sqlx::query_as(
        "SELECT email, role FROM invites WHERE token_digest = ? AND used_at IS NULL AND expires_at > ?",
    ).bind(token_digest(token)).bind(at).fetch_optional(db).await
}

async fn register(
    WriteOrigin: WriteOrigin,
    source: RequestSource,
    State(state): State<Server>,
    headers: HeaderMap,
    Body(input): Body<Registration>,
) -> Result<SessionReply<Email>, ApiError> {
    rate_limit(&state.store, source, "register", 10).await?;
    let email = validate_email(&input.email)?.to_owned();
    // A new account has no second factor yet.
    password::validate(&input.password, false)?;
    let name = bounded_text(&input.name, 120, "Use a name with at most 120 characters.")?;
    let invite = input.invite.as_deref().filter(|value| !value.is_empty());
    if let Some(token) = invite {
        validate_link_token(token)?;
    }
    let hash = hash_password(input.password)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    let at = now();
    let (setup, signup): (bool, Signup) = sqlx::query_as(
        "SELECT NOT EXISTS(SELECT 1 FROM users), signup FROM server_settings WHERE id = 1",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let role = if setup {
        let code = super::setup_code().map_err(ApiError::internal)?;
        if !code.matches(input.setup_code.as_deref().unwrap_or_default()) {
            return Err(forbidden(
                "Enter the setup code from the server's log. The server prints it when it starts without users.",
            ));
        }
        Role::Admin
    } else if let Some(token) = invite {
        let invitation = find_invite(&mut tx, token, at)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| forbidden("This invite link is no longer valid."))?;
        if invitation
            .email
            .is_some_and(|target| !target.eq_ignore_ascii_case(&email))
        {
            return Err(forbidden("This invite is for a different email address."));
        }
        invitation.role
    } else if signup == Signup::Open {
        Role::User
    } else {
        return Err(forbidden("Sign-up is by invitation only."));
    };
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email = ?)")
        .bind(&email)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if exists {
        return Err(conflict("An account with this email already exists."));
    }
    let id = insert_account(&mut tx, &email, name, &hash, role, at)
        .await
        .map_err(ApiError::internal)?;
    if let Some(token) = invite.filter(|_| !setup) {
        sqlx::query("UPDATE invites SET used_at = ?, used_by = ? WHERE token_digest = ?")
            .bind(at)
            .bind(id)
            .bind(token_digest(token))
            .execute(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    }
    let cookie = start(&mut tx, id, &headers, at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    lifecycle::kick_sign_in(state, id);
    Ok(with_cookie(cookie, Email { email }))
}

#[derive(Deserialize, JsonSchema)]
/// Credentials for password sign-in.
struct Login {
    /// Sign-in email address.
    email: String,
    /// Current password.
    #[schemars(extend("writeOnly" = true))]
    password: String,
}

/// A pending sign-in that needs an authenticator or recovery code.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SecondFactor {
    /// Submit this challenge and a code to /api/auth/second-factor. It expires after five minutes.
    second_factor: String,
}

/// The result of a password sign-in.
#[derive(JsonSchema, Serialize)]
#[serde(untagged)]
enum LoginResult {
    /// The response sets an HTTP-only session cookie.
    SignedIn(Email),
    /// A code is required before starting the session.
    Challenge(SecondFactor),
}

async fn login(
    WriteOrigin: WriteOrigin,
    source: RequestSource,
    State(state): State<Server>,
    headers: HeaderMap,
    Body(input): Body<Login>,
) -> Result<SessionReply<LoginResult>, ApiError> {
    rate_limit(&state.store, source, "login", 10).await?;
    let email = input.email.trim();
    if email.is_empty()
        || email.encode_utf16().count() > 320
        || input.password.is_empty()
        || input.password.encode_utf16().count() > PASSWORD_LIMIT
    {
        return Err(invalid("Enter an email and password."));
    }
    let account: Option<(i64, String, String)> = sqlx::query_as(
        "SELECT id, email, password_hash FROM users WHERE email = ? AND disabled_at IS NULL AND purge_requested_at IS NULL",
    )
    .bind(email)
    .fetch_optional(&state.store.server)
    .await
    .map_err(ApiError::internal)?;
    let hash = account
        .as_ref()
        .map_or_else(|| DUMMY_HASH.to_owned(), |row| row.2.clone());
    let verified = verify_password(input.password, hash).await?;
    let denied = || {
        problem(
            StatusCode::UNAUTHORIZED,
            "Email or password is not correct.",
        )
    };
    let (id, email, hash) = account.filter(|_| verified).ok_or_else(denied)?;
    let mut tx = write_transaction(&state.store).await?;
    let unchanged: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND email = ?
                       AND password_hash = ? AND disabled_at IS NULL AND purge_requested_at IS NULL)",
    )
    .bind(id)
    .bind(&email)
    .bind(hash)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if !unchanged {
        return Err(denied());
    }
    let at = now();
    if let Some(second_factor) = factors::challenge(&mut tx, id, at).await? {
        tx.commit().await.map_err(ApiError::internal)?;
        return Ok(without_cookie(LoginResult::Challenge(SecondFactor {
            second_factor,
        })));
    }
    let cookie = start(&mut tx, id, &headers, at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    lifecycle::kick_sign_in(state, id);
    Ok(with_cookie(cookie, LoginResult::SignedIn(Email { email })))
}

async fn logout(
    WriteOrigin: WriteOrigin,
    State(state): State<Server>,
    headers: HeaderMap,
) -> Result<SessionReply<Done>, ApiError> {
    let mut conn = state
        .store
        .server
        .acquire()
        .await
        .map_err(ApiError::internal)?;
    drop_cookie_session(&mut conn, &headers).await?;
    Ok(with_cookie(expired_cookie()?, Done { ok: true }))
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Identity and expiration of the active session.
struct SessionUser {
    /// Postroom user ID in decimal form.
    account_id: String,
    /// Sign-in email address.
    email: String,
    /// Display name. Empty when not set.
    name: String,
    /// Role on this server.
    role: Role,
    /// Whether a mail account is configured.
    mail_connected: bool,
    /// When the session ends if it is not used again, in Unix milliseconds: the idle limit from
    /// its last use, at most the absolute limit from its sign-in.
    #[serde(rename = "expires_at")]
    expires_at: i64,
}

#[derive(Serialize, JsonSchema)]
/// Current session, with an empty user when the session has ended.
struct SessionStatus {
    /// The signed-in user, or null without a valid session.
    user: Option<SessionUser>,
}

async fn session_user(store: &Store, session: Session) -> Result<SessionUser, ApiError> {
    let expires_at = session.expires_at(current_limits()?);
    let row = session.row;
    Ok(SessionUser {
        account_id: row.user_id.to_string(),
        email: row.email,
        name: row.name,
        role: row.role,
        mail_connected: mail_connected(store, row.user_id).await?,
        expires_at,
    })
}

async fn session(
    State(state): State<Server>,
    headers: HeaderMap,
) -> Result<Json<SessionStatus>, ApiError> {
    let Some(mut session) = Session::lookup(&state.store, &headers).await? else {
        return Ok(Json(SessionStatus { user: None }));
    };
    session.touch(&state.store).await;
    Ok(Json(SessionStatus {
        user: Some(session_user(&state.store, session).await?),
    }))
}

#[derive(FromRow)]
struct Rotation {
    expires_at: i64,
    rotated_at: i64,
    current: bool,
    rotation_nonce: Option<Vec<u8>>,
}

fn rotated_token(predecessor: &str, nonce: &[u8]) -> String {
    // An overlapping request can recover the same successor using its predecessor.
    // The database nonce and digest alone do not reveal either credential.
    let mut mac = Hmac::<Sha256>::new_from_slice(predecessor.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(b"postroom:session-rotation:");
    mac.update(nonce);
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

async fn renew(
    State(state): State<Server>,
    mut session: Session,
) -> Result<SessionReply<SessionStatus>, ApiError> {
    let limits = current_limits()?;
    let mut tx = write_transaction(&state.store).await?;
    let at = now();
    let cut = limits.cutoffs(at);
    let digest = token_digest(&session.token);
    let rotation: Rotation = sqlx::query_as(concat!(
        "SELECT s.expires_at, s.rotated_at, s.token_digest = ? AS current, s.rotation_nonce
         FROM sessions s JOIN users a ON a.id = s.user_id
         WHERE s.id = ? AND a.disabled_at IS NULL AND a.purge_requested_at IS NULL AND ",
        session_alive!(),
        " AND ",
        token_matches!()
    ))
    .bind(&digest)
    .bind(session.id())
    .bind(cut.at)
    .bind(cut.idle)
    .bind(cut.age)
    .bind(&digest)
    .bind(&digest)
    .bind(at)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(unauthenticated)?;

    let (token, expiry) = if rotation.current && rotation.rotated_at <= at - DAY {
        let nonce = random_bytes::<32>().map_err(ApiError::internal)?;
        let token = rotated_token(&session.token, &nonce);
        // A new token, not a longer session: never past the absolute limit from the sign-in.
        let expiry = limits.expiry(session.row.created_at, at);
        sqlx::query(
            "UPDATE sessions SET previous_digest = token_digest, previous_expires_at = ?,
             token_digest = ?, rotation_nonce = ?, rotated_at = ?, expires_at = ? WHERE id = ?",
        )
        .bind(at + ROTATION_GRACE)
        .bind(token_digest(&token))
        .bind(nonce.as_slice())
        .bind(at)
        .bind(expiry)
        .bind(session.id())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        (Some(token), expiry)
    } else if !rotation.current {
        let nonce = rotation
            .rotation_nonce
            .ok_or_else(|| ApiError::internal("session rotation is missing its nonce"))?;
        (
            Some(rotated_token(&session.token, &nonce)),
            rotation.expires_at,
        )
    } else {
        (None, rotation.expires_at)
    };
    tx.commit().await.map_err(ApiError::internal)?;
    session.row.expires_at = expiry;
    let ends = session.row.created_at + limits.max;
    let status = SessionStatus {
        user: Some(session_user(&state.store, session).await?),
    };
    if let Some(token) = token {
        Ok(with_cookie(
            session_cookie(&token, ((ends - now()) / 1000).max(0))?,
            status,
        ))
    } else {
        Ok(without_cookie(status))
    }
}

pub(super) fn validate_link_token(token: &str) -> Result<(), ApiError> {
    if token.is_empty() || token.len() > 128 {
        return Err(invalid("A link token is required."));
    }
    Ok(())
}

/// The token from an invitation or reset link.
#[derive(Deserialize, JsonSchema)]
struct LinkToken {
    /// Single-use invitation or reset token, up to 128 characters.
    token: String,
}

#[derive(Serialize, JsonSchema)]
/// Details available to the holder of a valid invitation.
struct InviteStatus {
    /// Whether the invitation is unused and unexpired.
    valid: bool,
    /// The only email address that can redeem the invitation, or null for any address.
    /// Omitted when the invitation is not valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<Option<String>>,
    /// Role that registration assigns. Omitted when the invitation is not valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<Role>,
}

async fn invite_details(
    State(state): State<Server>,
    source: RequestSource,
    AuthQuery(query): AuthQuery<LinkToken>,
) -> Result<Json<InviteStatus>, ApiError> {
    rate_limit(&state.store, source, "invite", 30).await?;
    validate_link_token(&query.token)?;
    let mut conn = state
        .store
        .server
        .acquire()
        .await
        .map_err(ApiError::internal)?;
    let invite = find_invite(&mut conn, &query.token, now())
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(match invite {
        Some(invite) => InviteStatus {
            valid: true,
            email: Some(invite.email),
            role: Some(invite.role),
        },
        None => InviteStatus {
            valid: false,
            email: None,
            role: None,
        },
    }))
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Account and recovery options for a valid reset link.
struct ResetStatus {
    /// Whether the link is unused, unexpired and belongs to an active user.
    valid: bool,
    /// Email address of the user. Omitted when the link is not valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    /// Whether the reset also removes the authenticator and recovery codes.
    /// Omitted when the link is not valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    clears_two_step: Option<bool>,
    /// Whether the reset also disconnects the user's apps: the personal MCP token and connected
    /// OAuth apps. Omitted when the link is not valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    revokes_apps: Option<bool>,
    /// The fewest characters (Unicode code points) the new password needs: 8 when the account
    /// keeps a passkey or two-step sign-in after the reset, else 15. Omitted when the link is not
    /// valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    password_min_length: Option<usize>,
}

/// Whether the user keeps a second factor after redeeming a reset link: a passkey, or the
/// authenticator unless the link removes it.
async fn factor_after_reset(
    db: &mut SqliteConnection,
    user: i64,
    clear_two_step: bool,
) -> Result<bool, ApiError> {
    password::second_factor(db, user, !clear_two_step).await
}

async fn find_reset(
    db: &mut SqliteConnection,
    token: &str,
    at: i64,
) -> sqlx::Result<Option<(i64, String, bool, bool)>> {
    sqlx::query_as(
        "SELECT a.id AS user_id, a.email, r.clear_two_step, r.revoke_apps FROM password_resets r JOIN users a ON a.id = r.user_id
         WHERE r.token_digest = ? AND r.used_at IS NULL AND r.expires_at > ? AND a.disabled_at IS NULL AND a.purge_requested_at IS NULL",
    ).bind(token_digest(token)).bind(at).fetch_optional(db).await
}

async fn reset_details(
    State(state): State<Server>,
    source: RequestSource,
    AuthQuery(query): AuthQuery<LinkToken>,
) -> Result<Json<ResetStatus>, ApiError> {
    rate_limit(&state.store, source, "reset", 30).await?;
    validate_link_token(&query.token)?;
    let mut conn = state
        .store
        .server
        .acquire()
        .await
        .map_err(ApiError::internal)?;
    let reset = find_reset(&mut conn, &query.token, now())
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(match reset {
        Some((user, email, clear_two_step, revoke_apps)) => ResetStatus {
            valid: true,
            email: Some(email),
            clears_two_step: Some(clear_two_step),
            revokes_apps: Some(revoke_apps),
            password_min_length: Some(password::minimum(
                factor_after_reset(&mut conn, user, clear_two_step).await?,
            )),
        },
        None => ResetStatus {
            valid: false,
            email: None,
            clears_two_step: None,
            revokes_apps: None,
            password_min_length: None,
        },
    }))
}

#[derive(Deserialize, JsonSchema)]
/// Consume a reset link and revoke existing sessions.
struct PasswordReset {
    /// Single-use token from the reset link.
    token: String,
    /// Replacement password: at most 1,024 characters (Unicode code points), at least
    /// `passwordMinLength` of the link's status, and not on the list of common passwords.
    #[schemars(extend("writeOnly" = true))]
    password: String,
}

async fn reset_password(
    WriteOrigin: WriteOrigin,
    State(state): State<Server>,
    source: RequestSource,
    Body(input): Body<PasswordReset>,
) -> Result<Json<Email>, ApiError> {
    rate_limit(&state.store, source, "reset", 30).await?;
    validate_link_token(&input.token)?;
    let expired = || forbidden("This reset link is no longer valid. Ask for a new one.");
    // The rule for the new password depends on the second factor the account keeps.
    {
        let mut conn = state
            .store
            .server
            .acquire()
            .await
            .map_err(ApiError::internal)?;
        let (user, _, clear_two_step, _) = find_reset(&mut conn, &input.token, now())
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(expired)?;
        let factor = factor_after_reset(&mut conn, user, clear_two_step).await?;
        password::validate(&input.password, factor)?;
    }
    let hash = hash_password(input.password)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    let at = now();
    let (id, email, clear_two_step, revoke) = find_reset(&mut tx, &input.token, at)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(expired)?;
    sqlx::query("UPDATE password_resets SET used_at = ? WHERE token_digest = ?")
        .bind(at)
        .bind(token_digest(&input.token))
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?")
        .bind(hash)
        .bind(at)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("DELETE FROM sessions WHERE user_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if clear_two_step {
        factors::clear(&mut tx, id).await?;
    } else {
        factors::invalidate_challenges(&mut tx, id).await?;
    }
    if revoke {
        revoke_apps(&mut tx, id).await?;
    }
    let detail = [
        clear_two_step.then_some("Two-step sign-in turned off"),
        revoke.then_some("Apps disconnected"),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ");
    audit(&mut tx, id, "account.password-reset", Some(id), &detail).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Email { email }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_limits_default_parse_and_refuse_bad_values() {
        assert_eq!(Limits::parse(None, None).unwrap(), Limits::DEFAULT);
        assert_eq!(Limits::parse(Some(""), Some(" ")).unwrap(), Limits::DEFAULT);
        assert_eq!(
            Limits::parse(Some("7"), Some(" 90 ")).unwrap(),
            Limits {
                idle: 7 * DAY,
                max: 90 * DAY
            }
        );
        for bad in ["0", "-1", "3651", "1.5", "a week"] {
            let error = Limits::parse(Some(bad), None).unwrap_err().to_string();
            assert!(error.starts_with("POSTROOM_SESSION_IDLE_DAYS"), "{error}");
            let error = Limits::parse(None, Some(bad)).unwrap_err().to_string();
            assert!(error.starts_with("POSTROOM_SESSION_MAX_DAYS"), "{error}");
        }
    }

    #[test]
    fn a_session_ends_at_its_idle_or_absolute_limit_whichever_comes_first() {
        let limits = Limits {
            idle: 30 * DAY,
            max: 180 * DAY,
        };
        // Used often: the absolute limit ends it.
        assert_eq!(limits.expiry(0, 170 * DAY), 180 * DAY);
        // Left alone: the idle limit ends it.
        assert_eq!(limits.expiry(0, 10 * DAY), 40 * DAY);
        let cut = limits.cutoffs(200 * DAY);
        assert_eq!(
            (cut.at, cut.idle, cut.age),
            (200 * DAY, 170 * DAY, 20 * DAY)
        );
    }
}
