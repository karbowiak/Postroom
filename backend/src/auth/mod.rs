/// The session row `s` is still valid: before its expiry, used within the idle limit and younger
/// than the absolute limit (`session::Limits`). Binds `Cutoffs::at`, `Cutoffs::idle` and
/// `Cutoffs::age`, in that order.
macro_rules! session_alive {
    () => {
        "s.expires_at > ? AND s.last_seen_at > ? AND s.created_at > ?"
    };
}

mod account;
mod admin;
mod factors;
mod lifecycle;
mod passkeys;
mod password;
mod session;
#[cfg(test)]
mod tests;

use std::{
    env,
    net::{IpAddr, SocketAddr},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicI64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use aide::axum::ApiRouter;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::{
    Json,
    extract::{
        ConnectInfo, DefaultBodyLimit, FromRequestParts, OptionalFromRequest, Path, Query, Request,
    },
    http::{HeaderMap, Method, StatusCode, header, request::Parts},
    middleware,
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sqlx::{Sqlite, SqliteConnection, Transaction};
use tokio::sync::Semaphore;
use url::{Host, Url};
use uuid::Uuid;

use crate::{
    api::{ApiError, Body, Server},
    secrets::random_bytes,
    storage::{Mailbox, Store, token_digest},
};

pub(crate) use lifecycle::{recover_purges, recover_sign_ins};
pub use session::identify;
pub(crate) use session::{Session, current_session, identify_live, live_session_active};

const DAY: i64 = 86_400_000;
const RATE_WINDOW: i64 = 900_000;
pub(crate) const COOKIE_NAME: &str = "imapmcp_session";
const PASSWORD_LIMIT: usize = 1024;
const DUMMY_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$cG9zdHJvb20tZHVtbXktc2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

static CONFIG: OnceLock<Result<Config, String>> = OnceLock::new();
static PASSWORD_JOBS: Semaphore = Semaphore::const_new(4);
static PRUNE_AFTER: AtomicI64 = AtomicI64::new(0);
static SETUP_CODE: OnceLock<SetupCode> = OnceLock::new();

/// The code the first registration needs, so a server reachable before anyone registered
/// cannot be claimed by a stranger. `POSTROOM_SETUP_CODE` sets it; otherwise the server makes
/// one when it starts and prints it while it has no users.
pub struct SetupCode {
    /// Its letters and digits, as compared.
    normalized: String,
    /// Whether the operator set it (and knows it), so the server does not print it.
    pub configured: bool,
}

impl SetupCode {
    /// The code, in groups of four for reading out: `7KQM-2XWR-9TPD`.
    pub fn display(&self) -> String {
        self.normalized
            .as_bytes()
            .chunks(4)
            .map(|group| String::from_utf8_lossy(group))
            .collect::<Vec<_>>()
            .join("-")
    }

    fn matches(&self, input: &str) -> bool {
        let input = normalize_setup_code(input);
        !input.is_empty() && token_digest(&input) == token_digest(&self.normalized)
    }
}

/// Letters and digits only, in capitals: `7kqm 2xwr-9tpd` is `7KQM2XWR9TPD`.
fn normalize_setup_code(raw: &str) -> String {
    raw.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// The server's setup code: `POSTROOM_SETUP_CODE`, or 12 random characters without look-alikes.
pub fn setup_code() -> anyhow::Result<&'static SetupCode> {
    if let Some(code) = SETUP_CODE.get() {
        return Ok(code);
    }
    let code = match env::var("POSTROOM_SETUP_CODE") {
        Ok(raw) => {
            let normalized = normalize_setup_code(&raw);
            anyhow::ensure!(
                normalized.len() >= 12,
                "POSTROOM_SETUP_CODE needs at least 12 letters or digits."
            );
            SetupCode {
                normalized,
                configured: true,
            }
        }
        Err(env::VarError::NotPresent) => {
            const ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
            let normalized = random_bytes::<12>()?
                .iter()
                .map(|byte| char::from(ALPHABET[usize::from(byte & 31)]))
                .collect();
            SetupCode {
                normalized,
                configured: false,
            }
        }
        Err(error) => return Err(error.into()),
    };
    Ok(SETUP_CODE.get_or_init(|| code))
}

struct Config {
    origin: String,
    secure: bool,
    /// Trust a proxy on a loopback address (`POSTROOM_TRUST_PROXY`).
    trust_proxy: bool,
    /// Proxies on other addresses whose forwarded client address is trusted
    /// (`POSTROOM_TRUSTED_PROXIES`), such as a cluster's ingress.
    trusted_proxies: Vec<Network>,
}

/// An address or network of trusted proxies: `10.0.0.0/8`, `fd00::/8`, `192.0.2.7`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Network {
    address: IpAddr,
    prefix: u8,
}

impl Network {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let (address, prefix) = match raw.trim().split_once('/') {
            Some((address, prefix)) => (address, Some(prefix)),
            None => (raw.trim(), None),
        };
        let address = address.parse::<IpAddr>().ok()?.to_canonical();
        let bits = if address.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(prefix) => prefix.parse::<u8>().ok().filter(|prefix| *prefix <= bits)?,
            None => bits,
        };
        Some(Self { address, prefix })
    }

    pub(crate) fn contains(&self, ip: IpAddr) -> bool {
        let (network, ip, bits) = match (self.address, ip.to_canonical()) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => (
                u128::from(u32::from(network)),
                u128::from(u32::from(ip)),
                32,
            ),
            (IpAddr::V6(network), IpAddr::V6(ip)) => (u128::from(network), u128::from(ip), 128),
            _ => return false,
        };
        let shift = bits - u32::from(self.prefix);
        shift >= bits || network >> shift == ip >> shift
    }
}

/// The client in an `X-Forwarded-For` value that trusted proxies appended to: read from the
/// right, the first address that is not itself a trusted proxy (a chain such as a CDN in front
/// of the cluster's ingress). None when an entry is not an address.
pub(crate) fn forwarded_client(header: &str, trusted: impl Fn(IpAddr) -> bool) -> Option<IpAddr> {
    let mut nearest = None;
    for entry in header.rsplit(',') {
        let ip = entry.trim().parse::<IpAddr>().ok()?.to_canonical();
        if !trusted(ip) {
            return Some(ip);
        }
        nearest = Some(ip);
    }
    nearest
}

impl Config {
    fn new(raw: &str, trust_proxy: bool, trusted_proxies: Vec<Network>) -> anyhow::Result<Self> {
        let invalid = "POSTROOM_PUBLIC_URL must be an HTTPS origin or an HTTP loopback origin.";
        let raw = raw.strip_suffix('/').unwrap_or(raw);
        let url = Url::parse(raw).map_err(|_| anyhow::anyhow!(invalid))?;
        let secure = url.scheme() == "https";
        let loopback = match url.host() {
            Some(Host::Domain(host)) => host == "localhost",
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        };
        let origin = url.origin().ascii_serialization();
        anyhow::ensure!(
            origin == raw && (secure || (url.scheme() == "http" && loopback)),
            invalid
        );
        Ok(Self {
            origin,
            secure,
            trust_proxy,
            trusted_proxies,
        })
    }

    /// Whether `ip` is a proxy whose forwarded client address counts.
    fn trusts(&self, ip: IpAddr) -> bool {
        (self.trust_proxy && ip.is_loopback())
            || self
                .trusted_proxies
                .iter()
                .any(|network| network.contains(ip))
    }

    fn from_env(default_origin: String) -> anyhow::Result<Self> {
        let origin = match env::var("POSTROOM_PUBLIC_URL") {
            Ok(value) => value,
            Err(env::VarError::NotPresent) => default_origin,
            Err(error) => return Err(error.into()),
        };
        let trust_proxy = match env::var("POSTROOM_TRUST_PROXY") {
            Ok(value) if value == "true" => true,
            Ok(value) if value == "false" => false,
            Err(env::VarError::NotPresent) => false,
            _ => anyhow::bail!("POSTROOM_TRUST_PROXY must be true or false."),
        };
        let trusted_proxies = match env::var("POSTROOM_TRUSTED_PROXIES") {
            Ok(value) => value
                .split(',')
                .filter(|entry| !entry.trim().is_empty())
                .map(|entry| {
                    Network::parse(entry).ok_or_else(|| {
                        anyhow::anyhow!(
                            "POSTROOM_TRUSTED_PROXIES must list IP addresses or networks, such as 10.0.0.0/8."
                        )
                    })
                })
                .collect::<anyhow::Result<Vec<_>>>()?,
            Err(env::VarError::NotPresent) => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        Self::new(&origin, trust_proxy, trusted_proxies)
    }
}

fn config() -> anyhow::Result<&'static Config> {
    CONFIG
        .get()
        .ok_or_else(|| anyhow::anyhow!("Auth configuration must be initialized before serving."))?
        .as_ref()
        .map_err(|error| anyhow::anyhow!(error.clone()))
}

pub(crate) fn public_origin() -> anyhow::Result<&'static str> {
    Ok(&config()?.origin)
}

pub fn validate_config(address: SocketAddr) -> anyhow::Result<()> {
    let default_origin = if address.ip().is_loopback() {
        format!("http://{address}")
    } else {
        format!("http://127.0.0.1:{}", address.port())
    };
    CONFIG.get_or_init(|| Config::from_env(default_origin).map_err(|error| error.to_string()));
    config()?;
    session::limits().map(|_| ())
}

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .merge(session::routes())
        .merge(account::routes())
        .merge(admin::routes())
        .merge(factors::routes())
        .merge(passkeys::routes())
        .layer(middleware::map_response(auth_headers))
        .layer(DefaultBodyLimit::max(16 * 1024))
}

async fn auth_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.remove(header::WWW_AUTHENTICATE);
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        header::HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        header::HeaderValue::from_static("no-referrer"),
    );
    response
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock predates the Unix epoch")
        .as_millis() as i64
}

fn problem(status: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError(status, message.into())
}

fn invalid(message: impl Into<String>) -> ApiError {
    problem(StatusCode::BAD_REQUEST, message)
}

fn forbidden(message: impl Into<String>) -> ApiError {
    problem(StatusCode::FORBIDDEN, message)
}

fn conflict(message: impl Into<String>) -> ApiError {
    problem(StatusCode::CONFLICT, message)
}

fn unauthenticated() -> ApiError {
    problem(StatusCode::UNAUTHORIZED, "Sign in to continue.")
}

fn not_found(message: impl Into<String>) -> ApiError {
    problem(StatusCode::NOT_FOUND, message)
}

fn require_origin(headers: &HeaderMap) -> Result<(), ApiError> {
    let expected = public_origin().map_err(ApiError::internal)?;
    let mut origins = headers.get_all(header::ORIGIN).iter();
    if origins
        .next()
        .is_some_and(|origin| origin.as_bytes() == expected.as_bytes())
        && origins.next().is_none()
    {
        return Ok(());
    }
    Err(forbidden("Request origin is not allowed."))
}

#[derive(aide::OperationIo)]
#[aide(input)]
pub(crate) struct WriteOrigin;

impl FromRequestParts<Server> for WriteOrigin {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &Server) -> Result<Self, ApiError> {
        require_origin(&parts.headers)?;
        Ok(Self)
    }
}

#[derive(aide::OperationIo)]
#[aide(input_with = "Json<T>", json_schema)]
struct OptionalBody<T>(T);

impl<T: DeserializeOwned> OptionalFromRequest<Server> for OptionalBody<T> {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &Server) -> Result<Option<Self>, ApiError> {
        <Json<T> as OptionalFromRequest<Server>>::from_request(request, state)
            .await
            .map(|value| value.map(|Json(value)| Self(value)))
            .map_err(|error| problem(error.status(), "Send a valid JSON request body."))
    }
}

#[derive(aide::OperationIo)]
#[aide(input_with = "Path<T>", json_schema)]
struct AuthPath<T>(T);

/// The identifier of the resource in this route.
#[derive(Deserialize, JsonSchema)]
struct ResourceId<T> {
    /// Resource identifier: a session or invitation UUID, or a decimal user ID.
    id: T,
}

impl<T: DeserializeOwned + Send> FromRequestParts<Server> for AuthPath<T> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Server) -> Result<Self, ApiError> {
        Path::from_request_parts(parts, state)
            .await
            .map(|Path(value)| Self(value))
            .map_err(|error| problem(error.status(), error.body_text()))
    }
}

#[derive(aide::OperationIo)]
#[aide(input_with = "Query<T>", json_schema)]
struct AuthQuery<T>(T);

impl<T: DeserializeOwned> FromRequestParts<Server> for AuthQuery<T> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &Server) -> Result<Self, ApiError> {
        Query::from_request_parts(parts, state)
            .await
            .map(|Query(value)| Self(value))
            .map_err(|error| problem(error.status(), error.body_text()))
    }
}

pub(crate) struct RequestSource(Option<IpAddr>);

// The client address is read from the connection and trusted proxy headers; it adds nothing to
// the API description.
impl aide::operation::OperationInput for RequestSource {}

impl FromRequestParts<Server> for RequestSource {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &Server) -> Result<Self, ApiError> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|peer| peer.0.ip());
        // A trusted proxy (on loopback with POSTROOM_TRUST_PROXY, or in POSTROOM_TRUSTED_PROXIES)
        // appends the address it saw. Values to the left of the trusted hops come from the client.
        let config = config().map_err(ApiError::internal)?;
        let forwarded = if peer.is_some_and(|ip| config.trusts(ip)) {
            let mut values = parts.headers.get_all("x-forwarded-for").iter();
            let value = values.next().and_then(|value| value.to_str().ok());
            if values.next().is_none() {
                value.and_then(|value| forwarded_client(value, |ip| config.trusts(ip)))
            } else {
                None
            }
        } else {
            None
        };
        Ok(Self(forwarded.or(peer)))
    }
}

async fn rate_limit(
    store: &Store,
    source: RequestSource,
    operation: &str,
    limit: i64,
) -> Result<(), ApiError> {
    rate_limit_for(store, source, operation, limit, RATE_WINDOW).await
}

pub(crate) async fn rate_limit_for(
    store: &Store,
    source: RequestSource,
    operation: &str,
    limit: i64,
    window_ms: i64,
) -> Result<(), ApiError> {
    let source = source
        .0
        .map_or_else(|| "local".into(), |ip| ip.to_canonical().to_string());
    let key = token_digest(&format!("{operation}:{source}"));
    let at = now();
    let count: i64 = sqlx::query_scalar(
        "INSERT INTO rate_limits (key, count, resets_at) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
            count = CASE WHEN resets_at <= ? THEN 1 ELSE min(count + 1, ?) END,
            resets_at = CASE WHEN resets_at <= ? THEN excluded.resets_at ELSE resets_at END
         RETURNING count",
    )
    .bind(key)
    .bind(at + window_ms)
    .bind(at)
    .bind(limit + 1)
    .bind(at)
    .fetch_one(&store.server)
    .await
    .map_err(ApiError::internal)?;
    if count > limit {
        return Err(problem(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Try again later.",
        ));
    }
    let due = PRUNE_AFTER.load(Ordering::Relaxed);
    if at >= due
        && PRUNE_AFTER
            .compare_exchange(due, at + 3_600_000, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        && let Err(error) = prune(store, at).await
    {
        tracing::warn!(failure = %crate::logging::Failure::of_value(&error), "Auth maintenance failed");
        PRUNE_AFTER.store(0, Ordering::Relaxed);
    }
    Ok(())
}

pub(crate) async fn prune(store: &Store, at: i64) -> sqlx::Result<()> {
    let mut tx = store.server.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM rate_limits WHERE resets_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM sessions WHERE expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM challenges WHERE expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE users SET totp_secret=NULL, totp_setup_session_id=NULL, totp_setup_expires_at=NULL WHERE totp_enabled_at IS NULL AND totp_setup_expires_at <= ?")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM invites WHERE expires_at <= ?")
        .bind(at - 30 * DAY)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM password_resets WHERE expires_at <= ?")
        .bind(at - 30 * DAY)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

pub(crate) fn random_token() -> anyhow::Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(random_bytes::<32>()?))
}

async fn hash_password(password: String) -> anyhow::Result<String> {
    let permit = PASSWORD_JOBS.acquire().await?;
    // The blocking task owns the permit, even if its HTTP caller disconnects.
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // Argon2 draws a random salt itself.
        Argon2::default()
            .hash_password(password.as_bytes())
            .map(|hash| hash.to_string())
            .map_err(|error| anyhow::anyhow!("could not hash password: {error}"))
    })
    .await?
}

async fn verify_password(password: String, hash: String) -> Result<bool, ApiError> {
    let permit = PASSWORD_JOBS.acquire().await.map_err(ApiError::internal)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let parsed = PasswordHash::new(&hash).map_err(ApiError::internal)?;
        Ok(Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok())
    })
    .await
    .map_err(ApiError::internal)?
}

/// The address rule for accounts and sign-in, also used for OpenPGP key addresses.
pub(crate) fn valid_email(email: &str) -> bool {
    if email.len() > 320 {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let Some((_, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    !local.is_empty()
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._+-'".contains(&byte))
        && suffix.len() >= 2
        && suffix.bytes().all(|byte| byte.is_ascii_alphabetic())
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

pub(crate) fn validate_email(email: &str) -> Result<&str, ApiError> {
    let email = email.trim();
    if !valid_email(email) {
        return Err(invalid("Enter a valid email address."));
    }
    Ok(email)
}

fn bounded_text<'a>(text: &'a str, max: usize, message: &str) -> Result<&'a str, ApiError> {
    let text = text.trim();
    if text.encode_utf16().count() > max || text.chars().any(char::is_control) {
        return Err(invalid(message));
    }
    Ok(text)
}

pub(crate) async fn write_transaction(
    store: &Store,
) -> Result<Transaction<'static, Sqlite>, ApiError> {
    store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)
}

/// A user's role on this server: `user` (a member with access to their own data) or `admin`
/// (an administrator who can also manage users, invitations and server settings).
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(crate) enum Role {
    User,
    Admin,
}

/// Who can register on this server: `invite` (only holders of an invitation) or `open` (anyone
/// with an email address).
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum Signup {
    Invite,
    Open,
}

/// Confirms that the change is complete.
#[derive(Serialize, JsonSchema)]
struct Done {
    /// Always true.
    ok: bool,
}

/// The email address of the affected user.
#[derive(Serialize, JsonSchema)]
struct Email {
    /// Sign-in email address.
    email: String,
}

async fn insert_account(
    db: &mut SqliteConnection,
    email: &str,
    name: &str,
    hash: &str,
    role: Role,
    at: i64,
) -> sqlx::Result<i64> {
    let id = sqlx::query_scalar(
        "INSERT INTO users (email, name, role, password_hash, password_changed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(email)
    .bind(name)
    .bind(role)
    .bind(hash)
    .bind(at)
    .bind(at)
    .fetch_one(db)
    .await?;
    Ok(id)
}

pub async fn create_admin(store: &Store, email: &str, password: &str) -> anyhow::Result<i64> {
    let email = email.trim();
    anyhow::ensure!(valid_email(email), "Enter a valid email address.");
    // A new account has no second factor yet.
    if let Some(problem) = password::problem(password, false) {
        anyhow::bail!(problem);
    }
    let hash = hash_password(password.to_owned()).await?;
    let mut tx = store.server.begin_with("BEGIN IMMEDIATE").await?;
    let initialized: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users)")
        .fetch_one(&mut *tx)
        .await?;
    anyhow::ensure!(!initialized, "A production account already exists.");
    let id = insert_account(&mut tx, email, "", &hash, Role::Admin, now()).await?;
    tx.commit().await?;
    Ok(id)
}

/// Disconnects a user's apps: the personal MCP token, connected OAuth apps (their grants and
/// tokens) and authorizations still waiting for their code exchange.
pub(crate) async fn revoke_apps(db: &mut SqliteConnection, user: i64) -> Result<(), ApiError> {
    for statement in [
        "DELETE FROM personal_tokens WHERE user_id = ?",
        "DELETE FROM oauth_grants WHERE user_id = ?",
        "DELETE FROM oauth_codes WHERE user_id = ?",
    ] {
        sqlx::query(statement)
            .bind(user)
            .execute(&mut *db)
            .await
            .map_err(ApiError::internal)?;
    }
    Ok(())
}

pub(crate) async fn audit(
    db: &mut SqliteConnection,
    actor: i64,
    action: &str,
    target: Option<i64>,
    detail: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO audit_log (actor_email, action, target_email, detail, created_at)
         VALUES (coalesce((SELECT email FROM users WHERE id = ?), ''), ?,
                 coalesce((SELECT email FROM users WHERE id = ?), ''), ?, ?)",
    )
    .bind(actor)
    .bind(action)
    .bind(target)
    .bind(detail)
    .bind(now())
    .execute(db)
    .await
    .map_err(ApiError::internal)?;
    Ok(())
}

async fn existing_mailbox(store: &Store, id: i64) -> Result<Option<Arc<Mailbox>>, ApiError> {
    store.existing_mailbox(id).await.map_err(ApiError::internal)
}

async fn mail_connected(store: &Store, id: i64) -> Result<bool, ApiError> {
    let Some(mailbox) = existing_mailbox(store, id).await? else {
        return Ok(false);
    };
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE type = 'mail')")
        .fetch_one(&mailbox.db)
        .await
        .map_err(ApiError::internal)
}
