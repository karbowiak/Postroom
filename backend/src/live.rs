use aide::{
    UseApi,
    axum::{ApiRouter, routing::get_with},
    generate::GenContext,
    openapi::Operation,
    operation::{OperationInput, ParamLocation, add_parameters, parameters_from_schema},
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Extension,
    extract::{
        State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::{FromRow, SqlitePool};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Server},
    imap, push,
};

mod snapshots;
mod wire;

use snapshots::{LiveSnapshots, MAX_SNAPSHOT_MESSAGE_BYTES, PANEL_REFRESH_INTERVAL, Panels};
use wire::{LiveClientMessage, LiveEvent, LiveInvalidationTopic, LiveServerMessage};

const LIMIT: i64 = 128;
const MAX_INBOUND_BYTES: usize = 1024;
const MAX_CONNECTIONS_PER_USER: usize = 10;
const MAX_TEXT_MESSAGES_PER_MINUTE: usize = 120;
type Connections = Arc<Mutex<HashMap<i64, usize>>>;

struct ConnectionSlot {
    user: i64,
    peers: Connections,
}

impl ConnectionSlot {
    fn acquire(user: i64, peers: Connections) -> Option<Self> {
        let mut counts = peers.lock().expect("live connections mutex");
        let count = counts.entry(user).or_default();
        if *count >= MAX_CONNECTIONS_PER_USER {
            return None;
        }
        *count += 1;
        drop(counts);
        Some(Self { user, peers })
    }
}

impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        let mut counts = self.peers.lock().expect("live connections mutex");
        if let Some(count) = counts.get_mut(&self.user) {
            *count -= 1;
            if *count == 0 {
                counts.remove(&self.user);
            }
        }
    }
}

/// Persisted invalidations. Queue changes are synthesized from the server's River jobs.
#[derive(Clone, Copy, PartialEq, Eq, Hash, sqlx::Type)]
#[sqlx(rename_all = "kebab-case")]
pub(crate) enum Topic {
    Mail,
    Connection,
    Settings,
    Activity,
    Sync,
    AiUsage,
}

/// Records a live event in the user's database, so connected clients refresh that topic.
pub(crate) async fn publish<'c>(
    db: impl sqlx::Executor<'c, Database = sqlx::Sqlite>,
    topic: Topic,
) -> sqlx::Result<()> {
    sqlx::query("INSERT INTO live_events(topic) VALUES (?)")
        .bind(topic)
        .execute(db)
        .await?;
    Ok(())
}

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/live",
            get_with(upgrade, |op| {
                op.id("openLiveEvents")
                    .summary("Subscribe to mailbox events and live panels over WebSocket.")
                    .description(
                        "Upgrades the connection to a WebSocket that sends invalidation hints and optional panel snapshots. \
                         The request needs the session cookie and one `Origin` header that matches the configured public origin. \
                         The `x-websocket` extension gives the message schemas and limits. \
                         Returns 401 without a valid session, 403 for a wrong origin, \
                         and 429 when the user already has 10 live connections.",
                    )
                    .response::<401, ApiError>()
            }),
        )
        .layer(Extension(Connections::default()))
}

struct LiveHandshake;

impl OperationInput for LiveHandshake {
    fn operation_input(ctx: &mut GenContext, operation: &mut Operation) {
        Actor::operation_input(ctx, operation);
        let schema = schemars::json_schema!({"type":"object","required":["Origin"],"properties":{
            "Origin":{"type":"string","description":"The configured public origin."}
        }});
        let params = parameters_from_schema(ctx, schema, ParamLocation::Header);
        add_parameters(ctx, operation, params);
        operation.extensions.insert(
            "x-websocket".into(),
            json!({
                "contentType":"application/json",
                "clientMessage":ctx.schema.subschema_for::<LiveClientMessage>(),
                "serverMessage":ctx.schema.subschema_for::<LiveServerMessage>(),
                "maxClientMessageBytes":MAX_INBOUND_BYTES,
                "maxClientFrameBytes":MAX_INBOUND_BYTES,
                "maxConnectionsPerUser":MAX_CONNECTIONS_PER_USER,
                "maxTextMessagesPerMinute":MAX_TEXT_MESSAGES_PER_MINUTE,
                "maxSnapshotMessageBytes":MAX_SNAPSHOT_MESSAGE_BYTES
            }),
        );
    }
}

/// Upgrade to the live mailbox and activity event stream.
///
/// Send UTF-8 JSON text messages using the `x-websocket` client schema. A current
/// session cookie and one `Origin` header matching the configured public origin are required.
///
/// The server sends `ready` and then `resync` on every connection. It also sends
/// `resync` after a gap in an event batch, an oversized backlog,
/// or a return to foreground.
/// On `resync`, reload `/api/status` and the active REST views. The cursor is a
/// server-side position, and the protocol has no client replay or resume cursor.
///
/// `events` are invalidation hints. Refresh workspace status and the affected
/// REST data. `mail` affects mail lists, bundles, file listings and open
/// readers. `sync` affects DAV views, `connection` affects mail connection status,
/// `settings` affects preferences and account data, and `activity` and `queue`
/// affect queue or work views. The first stored event per topic in a batch is
/// retained. A synthetic `queue` event uses the current cursor and can share an ID.
///
/// While hidden, or while it reports a desktop subscription in `presence`, a client
/// can receive `desktop-notifications` and claim pending deliveries through
/// `POST /api/account/notifications/desktop`; the claim's `active` suppresses them
/// for the app in front unless the device always notifies. `watch` holds
/// a viewer-specific folder lease. Send it again after reconnecting if needed.
/// Visible clients can receive a `status` snapshot on resync or workspace changes.
/// `subscribe` replaces the optional panel subscriptions for this connection.
/// Visible subscribers can receive `system` and `usage` on resync or in an
/// `events` message with an empty event list and the same cursor. The server
/// coalesces panel refreshes and can omit snapshots on time or size limits.
/// Use the corresponding REST views when a snapshot is absent.
/// Close code `4401` means the session expired, `4400` means an invalid client
/// message, and `4408` means the text message rate limit was exceeded.
async fn upgrade(
    State(server): State<Server>,
    Extension(peers): Extension<Connections>,
    shutdown: Option<Extension<CancellationToken>>,
    UseApi(headers, _): UseApi<HeaderMap, LiveHandshake>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let (user, session_id) = crate::auth::identify_live(&server.store, &headers)
        .await?
        .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED, "Sign in to continue.".into()))?;
    let slot = ConnectionSlot::acquire(user, peers).ok_or_else(|| {
        ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "Live connection limit exceeded.".into(),
        )
    })?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let shutdown = shutdown.map(|Extension(token)| token).unwrap_or_default();
    Ok(ws
        .max_message_size(MAX_INBOUND_BYTES)
        .max_frame_size(MAX_INBOUND_BYTES)
        .on_upgrade(move |mut socket| async move {
            let _slot = slot;
            let mut peer = LivePeer {
                server: &server,
                db: &mailbox.db,
                user,
                session_id: &session_id,
                id: Uuid::new_v4().simple().to_string(),
                visible: true,
                active: false,
                subscription: None,
                watching: false,
                panels: Panels::default(),
                panel_refresh: None,
            };
            let _ = session(&mut socket, &mut peer, shutdown).await;
            let _ = tokio::join!(
                peer.write_presence(false),
                imap::clear_view_interest(peer.db, &peer.id)
            );
        })
        .into_response())
}

#[derive(FromRow)]
struct Event {
    id: i64,
    topic: Topic,
    created_at: i64,
}

#[derive(Debug, PartialEq, Eq, FromRow)]
struct QueueRevision {
    id: i64,
    state: String,
    attempt: i64,
}

async fn queue_revision(db: &SqlitePool, user: i64) -> sqlx::Result<Vec<QueueRevision>> {
    sqlx::query_as(
        "SELECT j.id, j.state, j.attempt FROM job_runs r JOIN river_job j ON r.job_id=j.id
         WHERE r.user_id=? ORDER BY j.id DESC LIMIT 50",
    )
    .bind(user)
    .fetch_all(db)
    .await
}

async fn latest(db: &SqlitePool) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT COALESCE(MAX(id), 0) FROM live_events")
        .fetch_one(db)
        .await
}

async fn send(socket: &mut WebSocket, message: LiveServerMessage) -> anyhow::Result<()> {
    let text = serde_json::to_string(&message)?;
    tokio::time::timeout(
        Duration::from_secs(3),
        socket.send(Message::Text(text.into())),
    )
    .await??;
    Ok(())
}

async fn resync(socket: &mut WebSocket, peer: &mut LivePeer<'_>) -> anyhow::Result<()> {
    peer.schedule_panels(PANEL_REFRESH_INTERVAL);
    send_update(
        socket,
        peer,
        LiveServerMessage::Resync {
            account_id: peer.user.to_string(),
            snapshots: Box::default(),
        },
        true,
        peer.panels,
    )
    .await
}

async fn send_update(
    socket: &mut WebSocket,
    peer: &LivePeer<'_>,
    mut frame: LiveServerMessage,
    status: bool,
    panels: Panels,
) -> anyhow::Result<()> {
    let snapshots = if peer.visible && (status || panels.any()) {
        if !peer.session_active().await {
            close(socket, 4401, "Session expired").await;
            anyhow::bail!("live session expired before refresh");
        }
        let snapshots =
            snapshots::collect(peer.server, peer.user, peer.db, &frame, status, panels).await;
        if snapshots.any() && !peer.session_active().await {
            close(socket, 4401, "Session expired").await;
            anyhow::bail!("live session expired during refresh");
        }
        snapshots
    } else {
        LiveSnapshots::default()
    };
    match &mut frame {
        LiveServerMessage::Events { events, .. } if events.is_empty() && !snapshots.any() => {
            return Ok(());
        }
        LiveServerMessage::Events {
            snapshots: fields, ..
        }
        | LiveServerMessage::Resync {
            snapshots: fields, ..
        } => {
            **fields = snapshots;
        }
        _ => unreachable!("only update frames can carry snapshots"),
    }
    send(socket, frame).await
}

async fn close(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = tokio::time::timeout(
        Duration::from_secs(1),
        socket.send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        }))),
    )
    .await;
}

struct LivePeer<'a> {
    server: &'a Server,
    db: &'a SqlitePool,
    user: i64,
    session_id: &'a str,
    id: String,
    visible: bool,
    active: bool,
    subscription: Option<String>,
    watching: bool,
    panels: Panels,
    panel_refresh: Option<tokio::time::Instant>,
}

impl LivePeer<'_> {
    async fn session_active(&self) -> bool {
        crate::auth::live_session_active(&self.server.store, self.user, self.session_id)
            .await
            .unwrap_or(false)
    }

    fn schedule_panels(&mut self, delay: Duration) {
        self.panel_refresh =
            (self.visible && self.panels.any()).then(|| tokio::time::Instant::now() + delay);
    }

    async fn write_presence(&self, active: bool) -> anyhow::Result<()> {
        if let Some(subscription) = &self.subscription {
            push::record_presence(
                &self.server.store,
                self.user,
                self.session_id,
                &self.id,
                subscription,
                active,
            )
            .await?;
        }
        Ok(())
    }

    async fn renew_interests(&self) -> anyhow::Result<()> {
        if self.active {
            self.write_presence(true).await?;
        }
        if self.watching {
            imap::refresh_view_interest(self.db, &self.id).await?;
        }
        Ok(())
    }
}

async fn session(
    socket: &mut WebSocket,
    peer: &mut LivePeer<'_>,
    shutdown: CancellationToken,
) -> anyhow::Result<()> {
    let mut cursor = latest(peer.db).await?;
    let mut queue = queue_revision(&peer.server.store.server, peer.user).await?;
    let mut ticks = tokio::time::interval(Duration::from_secs(2));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut heartbeat = tokio::time::Instant::now();
    let mut window = heartbeat;
    let mut refreshed = heartbeat;
    let mut received = 0;
    send(socket, LiveServerMessage::Ready { cursor }).await?;
    resync(socket, peer).await?;
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => {
                close(socket, 1001, "Server stopping").await;
                break;
            },
            _ = ticks.tick() => {
                if !peer.session_active().await {
                    close(socket, 4401, "Session expired").await;
                    break;
                }
                if refreshed.elapsed() >= Duration::from_secs(15) {
                    peer.renew_interests().await?;
                    refreshed = tokio::time::Instant::now();
                }
                if peer.visible {
                    refresh(socket, peer, &mut cursor, &mut queue).await?;
                }
                // A desktop app notifies whenever it is not in front, visible behind other
                // windows too; its claim says whether it is active, which suppresses the notices.
                if peer.subscription.is_some() || !peer.visible {
                    for subscription_id in push::desktop_wakes(
                        &peer.server.store, peer.user, peer.session_id
                    ).await? {
                        send(socket, LiveServerMessage::DesktopNotifications { subscription_id }).await?;
                    }
                }
                if heartbeat.elapsed() >= Duration::from_secs(20) {
                    send(socket, LiveServerMessage::Heartbeat { cursor }).await?;
                    heartbeat = tokio::time::Instant::now();
                }
            },
            message = socket.recv() => {
                let Some(message) = message else { break };
                let Message::Text(text) = message? else { continue };
                if window.elapsed() >= Duration::from_secs(60) {
                    window = tokio::time::Instant::now();
                    received = 0;
                }
                received += 1;
                if received > MAX_TEXT_MESSAGES_PER_MINUTE {
                    close(socket, 4408, "Message limit exceeded").await;
                    break;
                }
                if !process_message(socket, &text, peer).await? {
                    close(socket, 4400, "Invalid live message").await;
                    break;
                }
            }
        }
    }
    Ok(())
}

async fn process_message(
    socket: &mut WebSocket,
    text: &str,
    peer: &mut LivePeer<'_>,
) -> anyhow::Result<bool> {
    let Ok(message) = serde_json::from_str::<LiveClientMessage>(text) else {
        return Ok(false);
    };
    match message {
        LiveClientMessage::Ping => send(socket, LiveServerMessage::Pong).await?,
        LiveClientMessage::Presence {
            active,
            visible,
            subscription_id,
        } => {
            if subscription_id.as_ref().is_some_and(|id| {
                id.len() != 64
                    || !id
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            }) {
                return Ok(false);
            }
            if peer.subscription != subscription_id {
                peer.write_presence(false).await?;
                peer.subscription = subscription_id;
            }
            peer.active = active;
            peer.write_presence(active).await?;
            let next = visible.unwrap_or(active);
            let foreground = !peer.visible && next;
            peer.visible = next;
            if foreground {
                resync(socket, peer).await?;
            } else if !next {
                peer.panel_refresh = None;
            }
        }
        LiveClientMessage::Subscribe { topics } => {
            if topics.len() > 2 {
                return Ok(false);
            }
            peer.panels = Panels::from_topics(&topics);
            peer.schedule_panels(Duration::ZERO);
        }
        LiveClientMessage::Watch {
            folder,
            mail_account_id,
        } => {
            if folder.len() > 500 {
                return Ok(false);
            }
            if folder.is_empty() {
                imap::clear_view_interest(peer.db, &peer.id).await?;
                peer.watching = false;
            } else {
                peer.watching =
                    imap::set_view_interest(peer.db, &peer.id, &folder, mail_account_id).await?;
                if !peer.watching {
                    imap::clear_view_interest(peer.db, &peer.id).await?;
                    send(socket, LiveServerMessage::WatchUnavailable { folder }).await?;
                }
            }
        }
    }
    Ok(true)
}

async fn refresh(
    socket: &mut WebSocket,
    peer: &mut LivePeer<'_>,
    cursor: &mut i64,
    queue: &mut Vec<QueueRevision>,
) -> anyhow::Result<()> {
    let events: Vec<Event> = sqlx::query_as(
        "SELECT id, topic, created_at FROM live_events WHERE id>? ORDER BY id LIMIT ?",
    )
    .bind(*cursor)
    .bind(LIMIT + 1)
    .fetch_all(peer.db)
    .await?;
    let previous = *cursor;
    let current_queue = queue_revision(&peer.server.store.server, peer.user).await?;
    let queue_changed = *queue != current_queue;
    *queue = current_queue;
    if events.len() as i64 > LIMIT
        || events
            .iter()
            .enumerate()
            .any(|(i, event)| event.id != previous + 1 + i as i64)
    {
        *cursor = latest(peer.db).await?;
        return resync(socket, peer).await;
    }
    if let Some(last) = events.last() {
        *cursor = last.id;
    }
    let status = events.iter().any(|event| event.topic != Topic::AiUsage);
    let usage_event = events.iter().any(|event| event.topic == Topic::AiUsage);
    let sample_due = peer
        .panel_refresh
        .is_some_and(|at| tokio::time::Instant::now() >= at);
    if sample_due {
        peer.schedule_panels(PANEL_REFRESH_INTERVAL);
    }
    let panels = peer.panels.requested(sample_due, usage_event);
    let mut topics = HashSet::new();
    let mut invalidations = Vec::new();
    for event in events {
        if topics.insert(event.topic) {
            invalidations.push(LiveEvent::from_stored(
                event.id,
                event.topic,
                event.created_at,
            ));
        }
    }
    if queue_changed {
        let created_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis() as i64;
        invalidations.push(LiveEvent::invalidation(
            *cursor,
            LiveInvalidationTopic::Queue,
            created_at,
        ));
    }
    if !invalidations.is_empty() || panels.any() {
        send_update(
            socket,
            peer,
            LiveServerMessage::Events {
                account_id: peer.user.to_string(),
                events: invalidations,
                cursor: *cursor,
                snapshots: Box::default(),
            },
            status,
            panels,
        )
        .await?;
    }
    Ok(())
}
