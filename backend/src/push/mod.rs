use aide::axum::ApiRouter;
use axum::{
    Json,
    extract::{DefaultBodyLimit, Query, State, rejection::QueryRejection},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection};
use uuid::Uuid;

use crate::{
    api::{ApiError, Body, Server},
    auth::{self, RequestSource, Session},
    secrets,
    storage::{Store, token_digest},
};

mod activity;
mod delivery;
mod provider;
#[cfg(test)]
mod tests;

pub(crate) use delivery::{Prepared, desktop_wakes, enqueue, process, record_presence, schedule};

const DEVICE_LIMIT: i64 = 20;

/// How the server delivers notifications to a device: `web` (browser Web Push), `unifiedpush`
/// (UnifiedPush, for example through ntfy), `fcm` (Firebase Cloud Messaging) or `desktop` (the
/// Postroom desktop app claims its deliveries through the API).
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Transport {
    Web,
    Unifiedpush,
    Fcm,
    Desktop,
}

impl Transport {
    fn name(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Unifiedpush => "unifiedpush",
            Self::Fcm => "fcm",
            Self::Desktop => "desktop",
        }
    }

    fn from_db(value: &str) -> anyhow::Result<Self> {
        match value {
            "web" => Ok(Self::Web),
            "unifiedpush" => Ok(Self::Unifiedpush),
            "fcm" => Ok(Self::Fcm),
            "desktop" => Ok(Self::Desktop),
            _ => anyhow::bail!("Unknown stored push transport"),
        }
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Browser subscription keys in unpadded base64url.
struct PushKeys {
    /// Public P-256 key of the subscription.
    #[schemars(length(min = 87, max = 87), regex(pattern = "^[A-Za-z0-9_-]+$"))]
    p256dh: String,
    /// Authentication secret of the subscription.
    #[schemars(length(min = 22, max = 22), regex(pattern = "^[A-Za-z0-9_-]+$"))]
    auth: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Encrypted Web Push or UnifiedPush subscription.
struct EncryptedSubscription {
    /// Push endpoint URL from the browser or the UnifiedPush distributor.
    #[schemars(length(max = 2048))]
    endpoint: String,
    /// Subscription expiry from the browser, in Unix milliseconds, when it has one.
    expiration_time: Option<f64>,
    /// Encryption keys of the subscription.
    keys: PushKeys,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Firebase Cloud Messaging installation token.
struct FcmSubscription {
    /// Registration token from the Firebase SDK.
    #[schemars(length(min = 20, max = 4096), regex(pattern = "^[A-Za-z0-9_:-]+$"))]
    token: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Desktop installation registered for local delivery.
struct DesktopSubscription {
    /// Installation UUID that the desktop app generated.
    #[schemars(extend("format" = "uuid"))]
    installation: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
#[schemars(rename = "NotificationDeviceRegistration")]
/// Bind a notification endpoint to the signed-in session using its transport.
enum Registration {
    /// A browser Web Push subscription.
    Web {
        /// The subscription from `PushManager.subscribe()`.
        subscription: EncryptedSubscription,
        /// Show the sender, subject and snippet. Defaults to false.
        #[serde(default)]
        preview: bool,
        /// Notify even while a Postroom window on this device is active. Defaults to false.
        #[serde(default, rename = "alwaysNotify")]
        always_notify: bool,
    },
    /// A UnifiedPush subscription on Android.
    Unifiedpush {
        /// The subscription from the UnifiedPush distributor. The endpoint must be public HTTPS.
        subscription: EncryptedSubscription,
        /// Show the sender, subject and snippet. Defaults to false.
        #[serde(default)]
        preview: bool,
        /// Notify even while a Postroom window on this device is active. Defaults to false.
        #[serde(default, rename = "alwaysNotify")]
        always_notify: bool,
        /// ID of an earlier UnifiedPush or Firebase device of the user that this one replaces.
        #[serde(rename = "replaceId")]
        #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
        replace_id: Option<String>,
    },
    /// A Firebase Cloud Messaging registration on Android.
    Fcm {
        /// The Firebase registration token.
        subscription: FcmSubscription,
        /// Show the sender, subject and snippet. Defaults to false.
        #[serde(default)]
        preview: bool,
        /// Notify even while a Postroom window on this device is active. Defaults to false.
        #[serde(default, rename = "alwaysNotify")]
        always_notify: bool,
        /// ID of an earlier UnifiedPush or Firebase device of the user that this one replaces.
        #[serde(rename = "replaceId")]
        #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
        replace_id: Option<String>,
    },
    /// A Postroom desktop installation that claims its deliveries.
    Desktop {
        /// The desktop installation.
        subscription: DesktopSubscription,
        /// Show the sender, subject and snippet. Defaults to false.
        #[serde(default)]
        preview: bool,
        /// Notify even while a Postroom window on this device is active. Defaults to false.
        #[serde(default, rename = "alwaysNotify")]
        always_notify: bool,
    },
}

/// The device to include in the notification settings.
#[derive(Deserialize, JsonSchema)]
struct SettingsQuery {
    /// Owned device whose current configuration should be included.
    #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
    id: Option<String>,
}

/// One notification device of the signed-in user.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DeviceId {
    /// Device ID returned by registration.
    #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
    id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Collect due notifications for a desktop installation.
struct DesktopClaim {
    /// Device ID returned by registration.
    #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
    id: String,
    /// The client currently displays the account. Mail notifications are then dropped unless
    /// the device has `alwaysNotify`.
    active: bool,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Server capabilities and notification settings for the requested device.
struct PushSettings {
    /// Public VAPID key used when subscribing in the browser.
    public_key: String,
    /// Firebase delivery is configured on this server.
    fcm_available: bool,
    /// Transport of the requested device, or null without a device.
    transport: Option<Transport>,
    /// Whether the requested device is registered to an active session of the user.
    enabled: bool,
    /// Whether notifications of the device show the sender, subject and snippet.
    preview: bool,
    /// Whether the device notifies even while a Postroom window on it is active.
    always_notify: bool,
    /// Last successful delivery to the device, in Unix milliseconds.
    last_delivered_at: Option<i64>,
    /// Fixed description of the last delivery error, when the last attempt failed.
    error: Option<String>,
}

#[derive(Serialize, JsonSchema)]
/// Saved preferences and identifier for a notification device.
struct SavedDevice {
    /// Device ID: 64 lowercase hex characters. Use it for tests, claims and removal.
    id: String,
    #[serde(flatten)]
    settings: PushSettings,
}

/// Confirms that the request is complete.
#[derive(Serialize, JsonSchema)]
struct OkResponse {
    /// Always true.
    ok: bool,
}

/// The kind of a notification device: `browser` (a web browser), `android` (an Android phone
/// through UnifiedPush or Firebase) or `desktop` (the Postroom desktop app).
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum DeviceKind {
    Browser,
    Android,
    Desktop,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// A notification device belonging to this user.
struct DeviceStatus {
    /// Device ID: 64 lowercase hex characters.
    id: String,
    /// Display name from the session's browser and operating system, such as `Firefox on Linux`.
    name: String,
    /// Kind of device.
    kind: DeviceKind,
    /// Delivery transport.
    route: Transport,
    /// Display name of the transport, such as `Web Push` or `UnifiedPush · ntfy`.
    route_label: String,
    /// Whether the device belongs to the session of the request.
    current: bool,
    /// Whether notifications show the sender, subject and snippet.
    preview: bool,
    /// Whether the device notifies even while a Postroom window on it is active.
    always_notify: bool,
    /// When the device was registered, in Unix milliseconds.
    created_at: i64,
    /// Last successful delivery, in Unix milliseconds.
    last_used_at: Option<i64>,
    /// Fixed description of the last delivery error, when the last attempt failed.
    error: Option<String>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "DesktopNotificationNotice")]
/// Notification content respecting the saved preview preference.
struct Notice {
    /// Notice ID. Each notice arrives once.
    id: String,
    /// Postroom user ID in decimal form.
    account_id: String,
    /// Notification title: the sender with preview, or `Postroom` without.
    title: String,
    /// Notification text: the subject and snippet with preview, or a fixed line without.
    body: String,
    /// App path to open when the user selects the notification.
    url: String,
    /// When the notice becomes stale, in Unix milliseconds.
    expires_at: i64,
    /// ID of the receiving UnifiedPush or Firebase device. Omitted for other transports.
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    /// True for a desktop test notification. Omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    test: Option<bool>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Delivery batch for the current desktop session.
struct ClaimedNotices {
    /// Up to 20 notices, oldest first.
    notifications: Vec<Notice>,
    /// Unread messages in the Inbox.
    unread: i64,
    /// True when more notices are due. Claim again to receive them.
    #[serde(skip_serializing_if = "Option::is_none")]
    has_more: Option<bool>,
}

#[derive(FromRow)]
struct Device {
    id: String,
    user_id: i64,
    session_id: String,
    transport: String,
    credentials: Vec<u8>,
    preview: bool,
    always_notify: bool,
    generation: String,
}

fn problem(code: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError(code, message.into())
}

fn internal(_: impl std::fmt::Display) -> ApiError {
    // Keep endpoint credentials, provider responses and mail contents out of logs.
    problem(
        StatusCode::INTERNAL_SERVER_ERROR,
        "The notification request could not be completed.",
    )
}

fn bad_request(message: &'static str) -> ApiError {
    problem(StatusCode::BAD_REQUEST, message)
}

fn missing() -> ApiError {
    problem(
        StatusCode::NOT_FOUND,
        "Enable notifications on this device first.",
    )
}

fn valid_id(id: &str) -> Result<(), ApiError> {
    if id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Ok(())
    } else {
        Err(bad_request("Use a valid notification device ID."))
    }
}

fn secret_scope(id: &str) -> String {
    format!("push:subscription:{id}")
}

pub(crate) fn routes() -> ApiRouter<Server> {
    let writes = ApiRouter::new()
        .api_route(
            "/api/account/notifications",
            aide::axum::routing::put_with(register, |op| {
                op.summary("Register a notification device.")
                    .description(
                        "Binds a Web Push, UnifiedPush, Firebase or desktop endpoint to the current session, \
                         or updates its preferences, and returns the device ID. \
                         The device stops receiving notifications when the session ends. \
                         Returns 400 for an invalid endpoint, key or token, 409 at 20 devices or when \
                         another user owns the endpoint, and 503 when Firebase is not configured.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .layer(DefaultBodyLimit::max(8192));
    let small_writes = ApiRouter::new()
        .api_route(
            "/api/account/notifications",
            aide::axum::routing::delete_with(remove, |op| {
                op.summary("Remove a notification device.").description(
                    "Deletes one of the signed-in user's notification devices and its pending deliveries. \
                     Returns 400 for a malformed device ID and 404 when the user has no device with this ID.",
                )
            }),
        )
        .api_route(
            "/api/account/notifications/test",
            aide::axum::routing::post_with(test, |op| {
                op.summary("Send a test notification.")
                    .description(
                        "Sends a test notification to one of the user's devices at once. \
                         For a desktop device, it queues the test for the next claim. \
                         Returns 404 for an unknown device, 410 when the provider reports an expired subscription, \
                         429 after 10 tests in one minute, and 502 when the provider rejects the delivery.",
                    )
                    .response::<410, ApiError>()
                    .response::<502, ApiError>()
            }),
        )
        .api_route(
            "/api/account/notifications/desktop",
            aide::axum::routing::post_with(desktop, |op| {
                op.summary("Claim pending desktop notifications.").description(
                    "Returns up to 20 due notifications for a desktop device of the current session \
                     and marks them as delivered, with the unread Inbox count. \
                     While `active` is true, the claim drops mail notifications \
                     unless the device has `alwaysNotify`. \
                     Returns 404 when the device is not a desktop device of this session.",
                )
            }),
        )
        .layer(DefaultBodyLimit::max(1024));
    ApiRouter::new()
        .api_route(
            "/api/account/notifications",
            aide::axum::routing::get_with(settings, |op| {
                op.summary("Read notification settings.").description(
                    "Returns the server's VAPID public key and Firebase availability. \
                     With `id`, it also returns the saved preferences and delivery state of that device \
                     when the signed-in user owns it. Returns 400 for a malformed `id`.",
                )
            }),
        )
        .api_route(
            "/api/account/notifications/devices",
            aide::axum::routing::get_with(devices, |op| {
                op.summary("List notification devices.").description(
                    "Returns each notification device of the signed-in user's active sessions, \
                     with its transport, preferences and last delivery. \
                     Devices of the current session come first.",
                )
            }),
        )
        .merge(activity::routes())
        .merge(writes)
        .merge(small_writes)
}

#[derive(FromRow)]
struct DeviceSettings {
    transport: String,
    preview: bool,
    always_notify: bool,
    last_delivered_at: Option<i64>,
    last_error: Option<String>,
}

async fn get_settings(
    store: &Store,
    user: i64,
    id: Option<&str>,
) -> Result<PushSettings, ApiError> {
    let row: Option<DeviceSettings> = match id {
        None => None,
        Some(id) => sqlx::query_as(
            "SELECT d.transport, d.preview, d.always_notify, d.last_delivered_at, d.last_error
             FROM push_devices d JOIN sessions s ON s.id=d.session_id
             WHERE d.id=? AND d.user_id=? AND s.expires_at>?",
        )
        .bind(id)
        .bind(user)
        .bind(auth::now())
        .fetch_optional(&store.server)
        .await
        .map_err(internal)?,
    };
    Ok(PushSettings {
        public_key: provider::public_key(store).await.map_err(internal)?,
        fcm_available: provider::fcm_available(),
        transport: row
            .as_ref()
            .map(|row| Transport::from_db(&row.transport))
            .transpose()
            .map_err(internal)?,
        enabled: row.is_some(),
        preview: row.as_ref().is_some_and(|row| row.preview),
        always_notify: row.as_ref().is_some_and(|row| row.always_notify),
        last_delivered_at: row.as_ref().and_then(|row| row.last_delivered_at),
        error: row.and_then(|row| row.last_error),
    })
}

/// Read push configuration and the settings for an optional owned notification device.
async fn settings(
    State(server): State<Server>,
    session: Session,
    query: Result<Query<SettingsQuery>, QueryRejection>,
) -> Result<Json<PushSettings>, ApiError> {
    let Query(query) = query.map_err(|_| bad_request("Invalid notification settings query."))?;
    let id = query.id.as_deref().filter(|id| !id.is_empty());
    if let Some(id) = id {
        valid_id(id)?;
    }
    Ok(Json(
        get_settings(&server.store, session.user_id(), id).await?,
    ))
}

struct ValidRegistration {
    transport: Transport,
    identity: String,
    credentials: Vec<u8>,
    distributor: Option<&'static str>,
    preview: bool,
    always_notify: bool,
    replace_id: Option<String>,
}

impl ValidRegistration {
    fn web(
        transport: Transport,
        subscription: EncryptedSubscription,
        preview: bool,
        always_notify: bool,
        replace_id: Option<String>,
    ) -> Result<Self, ApiError> {
        let endpoint = provider::endpoint(&subscription.endpoint, transport).map_err(|_| {
            bad_request(match transport {
                Transport::Web => "Unsupported browser push endpoint.",
                _ => "Use a public HTTPS UnifiedPush endpoint.",
            })
        })?;
        provider::validate_keys(&subscription)
            .map_err(|_| bad_request("Invalid push subscription encryption keys."))?;
        let identity = match transport {
            Transport::Web => subscription.endpoint.clone(),
            _ => format!("unifiedpush:{}", subscription.endpoint),
        };
        Ok(Self {
            transport,
            identity,
            credentials: serde_json::to_vec(&subscription).map_err(internal)?,
            distributor: if transport == Transport::Unifiedpush {
                provider::distributor(&endpoint)
            } else {
                None
            },
            preview,
            always_notify,
            replace_id,
        })
    }

    async fn validate(user: i64, registration: Registration) -> Result<Self, ApiError> {
        let valid = match registration {
            Registration::Web {
                subscription,
                preview,
                always_notify,
            } => Self::web(Transport::Web, subscription, preview, always_notify, None)?,
            Registration::Unifiedpush {
                subscription,
                preview,
                always_notify,
                replace_id,
            } => Self::web(
                Transport::Unifiedpush,
                subscription,
                preview,
                always_notify,
                replace_id,
            )?,
            Registration::Fcm {
                subscription,
                preview,
                always_notify,
                replace_id,
            } => {
                if !(20..=4096).contains(&subscription.token.len())
                    || !subscription
                        .token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
                {
                    return Err(bad_request("Invalid Firebase Cloud Messaging token."));
                }
                provider::validate_fcm().await.map_err(|_| {
                    problem(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Firebase Cloud Messaging is unavailable on this server.",
                    )
                })?;
                Self {
                    transport: Transport::Fcm,
                    identity: format!("fcm:{}", subscription.token),
                    credentials: serde_json::to_vec(&subscription).map_err(internal)?,
                    distributor: None,
                    preview,
                    always_notify,
                    replace_id,
                }
            }
            Registration::Desktop {
                subscription,
                preview,
                always_notify,
            } => {
                if subscription.installation.len() != 36
                    || Uuid::parse_str(&subscription.installation).is_err()
                {
                    return Err(bad_request("Invalid desktop installation ID."));
                }
                Self {
                    transport: Transport::Desktop,
                    identity: format!("desktop:{user}:{}", subscription.installation),
                    credentials: Vec::new(),
                    distributor: None,
                    preview,
                    always_notify,
                    replace_id: None,
                }
            }
        };
        if let Some(id) = valid.replace_id.as_deref() {
            valid_id(id)?;
        }
        Ok(valid)
    }
}

async fn save(
    store: &Store,
    conn: &mut SqliteConnection,
    user: i64,
    session_id: &str,
    registration: ValidRegistration,
) -> Result<String, ApiError> {
    let id: String = token_digest(&registration.identity)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let at = auth::now();
    // Expired sessions cannot hold onto an endpoint or occupy a device slot.
    sqlx::query(
        "DELETE FROM push_devices WHERE (user_id=? OR id=?) AND session_id IN
                    (SELECT id FROM sessions WHERE expires_at<=?)",
    )
    .bind(user)
    .bind(&id)
    .bind(at)
    .execute(&mut *conn)
    .await
    .map_err(internal)?;
    if let Some(replace) = registration
        .replace_id
        .as_deref()
        .filter(|replace| *replace != id)
    {
        sqlx::query("DELETE FROM push_devices WHERE user_id=? AND id=? AND transport IN ('unifiedpush','fcm')")
            .bind(user).bind(replace).execute(&mut *conn).await.map_err(internal)?;
    }
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM push_devices WHERE user_id=? AND id<>?")
            .bind(user)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(internal)?;
    if count >= DEVICE_LIMIT {
        return Err(problem(
            StatusCode::CONFLICT,
            "This account already has 20 notification devices.",
        ));
    }
    let credentials = secrets::seal(
        store.root(),
        user,
        &secret_scope(&id),
        &registration.credentials,
    )
    .map_err(internal)?;
    let saved = sqlx::query(
        "INSERT INTO push_devices (id,user_id,session_id,transport,credentials,distributor,preview,always_notify,created_at,generation)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, transport=excluded.transport,
            credentials=excluded.credentials, distributor=excluded.distributor, preview=excluded.preview,
            always_notify=excluded.always_notify, last_error=NULL, generation=excluded.generation
         WHERE push_devices.user_id=excluded.user_id",
    ).bind(&id).bind(user).bind(session_id).bind(registration.transport.name()).bind(credentials)
        .bind(registration.distributor).bind(registration.preview).bind(registration.always_notify)
        .bind(at).bind(Uuid::new_v4().to_string()).execute(&mut *conn).await.map_err(internal)?;
    if saved.rows_affected() != 1 {
        return Err(problem(
            StatusCode::CONFLICT,
            "Notifications on this device belong to another account. Disable them there first.",
        ));
    }
    Ok(id)
}

/// Register a browser or native notification device, or update its notification preferences.
async fn register(
    State(server): State<Server>,
    session: Session,
    Body(input): Body<Registration>,
) -> Result<Json<SavedDevice>, ApiError> {
    let store = &server.store;
    let user = session.user_id();
    let registration = ValidRegistration::validate(user, input).await?;
    provider::public_key(store).await.map_err(internal)?;
    let mut tx = store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    session.require_live(&mut tx).await?;
    let id = save(store, &mut tx, user, session.id(), registration).await?;
    tx.commit().await.map_err(internal)?;
    let settings = get_settings(store, user, Some(&id)).await?;
    Ok(Json(SavedDevice { id, settings }))
}

/// Revoke an owned push device and cancel its pending deliveries.
async fn remove(
    State(server): State<Server>,
    session: Session,
    Body(input): Body<DeviceId>,
) -> Result<Json<OkResponse>, ApiError> {
    let DeviceId { id } = input;
    valid_id(&id)?;
    let mut tx = server
        .store
        .server
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    session.require_live(&mut tx).await?;
    let removed = sqlx::query("DELETE FROM push_devices WHERE id=? AND user_id=?")
        .bind(id)
        .bind(session.user_id())
        .execute(&mut *tx)
        .await
        .map_err(internal)?
        .rows_affected();
    if removed == 0 {
        return Err(problem(
            StatusCode::NOT_FOUND,
            "The notification device does not exist.",
        ));
    }
    tx.commit().await.map_err(internal)?;
    Ok(Json(OkResponse { ok: true }))
}

#[derive(FromRow)]
struct ListedDevice {
    id: String,
    session_id: String,
    user_agent: String,
    transport: String,
    distributor: Option<String>,
    preview: bool,
    always_notify: bool,
    created_at: i64,
    last_delivered_at: Option<i64>,
    last_error: Option<String>,
}

fn browser_name(agent: &str, desktop: bool) -> String {
    let system = [
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Mac OS X", "macOS"),
        ("Macintosh", "macOS"),
        ("Windows", "Windows"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find(|(needle, _)| agent.contains(needle))
    .map(|(_, label)| label);
    let browser = [
        ("Edg/", "Edge"),
        ("OPR/", "Opera"),
        ("Opera", "Opera"),
        ("Firefox/", "Firefox"),
        ("Chrome/", "Chrome"),
        ("CriOS/", "Chrome"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find(|(needle, _)| agent.contains(needle))
    .map(|(_, label)| label);
    let name = if desktop {
        "Postroom desktop"
    } else if agent.is_empty() || system.is_some() {
        browser.unwrap_or("Browser")
    } else {
        browser.unwrap_or("Unknown browser")
    };
    system.map_or_else(|| name.into(), |system| format!("{name} on {system}"))
}

fn device_status(row: ListedDevice, session: &str) -> anyhow::Result<DeviceStatus> {
    let route = Transport::from_db(&row.transport)?;
    let (kind, route_label, name): (_, _, String) = match route {
        Transport::Web => (
            DeviceKind::Browser,
            "Web Push",
            browser_name(&row.user_agent, false),
        ),
        Transport::Unifiedpush => (
            DeviceKind::Android,
            if row.distributor.as_deref() == Some("ntfy") {
                "UnifiedPush · ntfy"
            } else {
                "UnifiedPush"
            },
            "Android phone".into(),
        ),
        Transport::Fcm => (
            DeviceKind::Android,
            "Firebase Cloud Messaging",
            "Android phone".into(),
        ),
        Transport::Desktop => (
            DeviceKind::Desktop,
            "Postroom desktop",
            browser_name(&row.user_agent, true),
        ),
    };
    Ok(DeviceStatus {
        id: row.id,
        name,
        kind,
        route,
        route_label: route_label.into(),
        current: row.session_id == session,
        preview: row.preview,
        always_notify: row.always_notify,
        created_at: row.created_at,
        last_used_at: row.last_delivered_at,
        error: row.last_error,
    })
}

/// List the signed-in account's notification devices and delivery status.
async fn devices(
    State(server): State<Server>,
    session: Session,
) -> Result<Json<Vec<DeviceStatus>>, ApiError> {
    let rows: Vec<ListedDevice> = sqlx::query_as(
        "SELECT d.id,d.session_id,s.user_agent,d.transport,d.distributor,d.preview,d.always_notify,
                d.created_at,d.last_delivered_at,d.last_error FROM push_devices d
         JOIN sessions s ON s.id=d.session_id
         WHERE d.user_id=? AND s.expires_at>?
         ORDER BY d.session_id=? DESC, COALESCE(d.last_delivered_at,d.created_at) DESC, d.id",
    )
    .bind(session.user_id())
    .bind(auth::now())
    .bind(session.id())
    .fetch_all(&server.store.server)
    .await
    .map_err(internal)?;
    Ok(Json(
        rows.into_iter()
            .map(|row| device_status(row, session.id()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?,
    ))
}

/// Send a test notification or make one available for the desktop installation to claim.
async fn test(
    State(server): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<DeviceId>,
) -> Result<Json<OkResponse>, ApiError> {
    auth::rate_limit_for(
        &server.store,
        source,
        &format!("push-test:{}", session.user_id()),
        10,
        60_000,
    )
    .await?;
    let DeviceId { id } = input;
    valid_id(&id)?;
    delivery::test(&server.store, &session, &id).await?;
    Ok(Json(OkResponse { ok: true }))
}

/// Claim pending notices for a desktop installation bound to the current session.
async fn desktop(
    State(server): State<Server>,
    session: Session,
    Body(input): Body<DesktopClaim>,
) -> Result<Json<ClaimedNotices>, ApiError> {
    let DesktopClaim { id, active } = input;
    valid_id(&id)?;
    Ok(Json(
        delivery::claim_desktop(&server.store, &session, &id, active).await?,
    ))
}
