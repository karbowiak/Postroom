use super::Topic;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::snapshots::LiveSnapshots;

/// JSON text messages accepted from a signed-in client after upgrade.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub(super) enum LiveClientMessage {
    /// Ask the server for a `pong` message.
    Ping,
    /// Report whether this window is active and visible, for notifications and refreshes.
    Presence {
        /// Whether this window is active for desktop notification suppression.
        active: bool,
        /// Whether to receive foreground invalidations. Defaults to active when omitted or null.
        visible: Option<bool>,
        /// Device identifier from the session's desktop notification registration.
        #[serde(rename = "subscriptionId")]
        #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
        subscription_id: Option<String>,
    },
    /// Replace the panels subscribed by this viewer. An empty list clears subscriptions.
    Subscribe {
        /// Panels to receive snapshots for, at most two.
        #[schemars(length(max = 2))]
        topics: Vec<LiveSubscriptionTopic>,
    },
    /// Ask the server to watch an open folder for new mail while this viewer shows it.
    Watch {
        /// Mailbox path of up to 500 UTF-8 bytes. An empty path releases this viewer's watch.
        #[schemars(length(max = 500))]
        folder: String,
        /// Omit or pass null to use the first account with a matching selectable folder.
        #[serde(rename = "mailAccountId")]
        mail_account_id: Option<i64>,
    },
}

// The unit variants of the wire enums carry no doc comments: documented variants turn the plain
// `enum` lists of the published contract into `oneOf` lists.

/// A panel that sends snapshots to a visible subscriber. `system` sends runtime and SQLite facts
/// in the `system` snapshot. `ai-usage` sends AI usage measurements in the `usage` snapshot.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum LiveSubscriptionTopic {
    System,
    AiUsage,
}

/// JSON text messages sent by the server. Fetch current data through the REST API.
#[derive(Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub(super) enum LiveServerMessage {
    /// Current event position for this connection. The server follows this with resync.
    Ready {
        /// Highest persisted event ID when the connection opened.
        cursor: i64,
    },
    /// Keepalive sent about every 20 seconds.
    Heartbeat {
        /// Highest persisted event ID processed.
        cursor: i64,
    },
    /// Answer to a `ping` message.
    Pong,
    /// Refresh the signed-in workspace and active views through REST.
    Resync {
        /// Postroom user ID in decimal form.
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(flatten)]
        snapshots: Box<LiveSnapshots>,
    },
    /// Data changed. Refresh the views that the event topics affect.
    Events {
        /// Postroom user ID in decimal form.
        #[serde(rename = "accountId")]
        account_id: String,
        /// One event per topic. Empty when the message carries only panel snapshots.
        events: Vec<LiveEvent>,
        /// Highest persisted event ID processed, including events coalesced out of this batch.
        cursor: i64,
        #[serde(flatten)]
        snapshots: Box<LiveSnapshots>,
    },
    /// Check the desktop delivery API for this subscription. This message contains no notification content.
    DesktopNotifications {
        /// Notification device ID with pending desktop deliveries.
        #[serde(rename = "subscriptionId")]
        subscription_id: String,
    },
    /// The server cannot watch the requested folder, and this viewer now holds no folder watch.
    WatchUnavailable {
        /// The folder path from the `watch` message.
        folder: String,
    },
}

/// The position and time of a live event.
#[derive(Serialize, JsonSchema)]
struct LiveEventPosition {
    /// Persisted event ID. A synthetic queue invalidation uses the current cursor and can share an ID.
    id: i64,
    /// Unix time in milliseconds.
    created_at: i64,
}

/// The data that an invalidation event affects. `mail` affects mail lists, bundles, file
/// listings and open readers. `connection` affects mail connection status. `settings` affects
/// preferences and account data. `activity` and `queue` affect queue and work views. `ai-usage`
/// affects AI usage measurements.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum LiveInvalidationTopic {
    Mail,
    Connection,
    Settings,
    Activity,
    Queue,
    AiUsage,
}

/// An empty payload.
#[derive(Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct LiveEmptyPayload {}

/// A hint to reload the REST data of one topic.
#[derive(Serialize, JsonSchema)]
pub(super) struct LiveInvalidationEvent {
    #[serde(flatten)]
    position: LiveEventPosition,
    /// The data that changed.
    topic: LiveInvalidationTopic,
    /// Always empty.
    payload: LiveEmptyPayload,
}

/// The topic of a sync event. Always `sync`.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum LiveSyncTopic {
    Sync,
}

/// The kind of data that a sync changed. `groupware` means calendars and contacts.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum LiveSyncSource {
    Groupware,
}

/// The details of a sync event.
#[derive(Serialize, JsonSchema)]
struct LiveSyncPayload {
    /// The kind of data that changed.
    source: LiveSyncSource,
}

/// A hint to reload the calendar and contacts views.
#[derive(Serialize, JsonSchema)]
pub(super) struct LiveSyncEvent {
    #[serde(flatten)]
    position: LiveEventPosition,
    /// Always `sync`.
    topic: LiveSyncTopic,
    /// The kind of data that changed.
    payload: LiveSyncPayload,
}

/// One event in an `events` message: an invalidation of one topic, or a groupware sync.
#[derive(Serialize, JsonSchema)]
#[serde(untagged)]
pub(super) enum LiveEvent {
    Invalidation(LiveInvalidationEvent),
    Sync(LiveSyncEvent),
}

impl LiveEvent {
    pub(super) fn from_stored(id: i64, topic: Topic, created_at: i64) -> Self {
        let known = match topic {
            Topic::Mail => LiveInvalidationTopic::Mail,
            Topic::Connection => LiveInvalidationTopic::Connection,
            Topic::Settings => LiveInvalidationTopic::Settings,
            Topic::Activity => LiveInvalidationTopic::Activity,
            Topic::AiUsage => LiveInvalidationTopic::AiUsage,
            Topic::Sync => {
                return Self::Sync(LiveSyncEvent {
                    position: LiveEventPosition { id, created_at },
                    topic: LiveSyncTopic::Sync,
                    payload: LiveSyncPayload {
                        source: LiveSyncSource::Groupware,
                    },
                });
            }
        };
        Self::invalidation(id, known, created_at)
    }

    pub(super) fn invalidation(id: i64, topic: LiveInvalidationTopic, created_at: i64) -> Self {
        Self::Invalidation(LiveInvalidationEvent {
            position: LiveEventPosition { id, created_at },
            topic,
            payload: LiveEmptyPayload {},
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn stored_topics_round_trip_through_publish_and_the_wire() -> anyhow::Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        let mut tx = db.begin().await?;
        for topic in [
            Topic::Mail,
            Topic::Connection,
            Topic::Settings,
            Topic::Activity,
            Topic::Sync,
            Topic::AiUsage,
        ] {
            crate::live::publish(&mut *tx, topic).await?;
        }
        tx.commit().await?;
        let rows: Vec<crate::live::Event> =
            sqlx::query_as("SELECT id,topic,created_at FROM live_events ORDER BY id")
                .fetch_all(&db)
                .await?;
        let mut topics = Vec::new();
        for row in rows {
            let frame =
                serde_json::to_value(LiveEvent::from_stored(row.id, row.topic, row.created_at))?;
            topics.push(frame["topic"].clone());
            assert_eq!(frame["id"], row.id);
            assert_eq!(frame["created_at"], row.created_at);
        }
        assert_eq!(
            json!(topics),
            json!([
                "mail",
                "connection",
                "settings",
                "activity",
                "sync",
                "ai-usage"
            ])
        );
        Ok(())
    }

    #[test]
    fn heartbeat_and_client_variants_keep_their_json_names() -> serde_json::Result<()> {
        assert_eq!(
            serde_json::to_value(LiveServerMessage::Heartbeat { cursor: 9 })?,
            json!({"type":"heartbeat","cursor":9})
        );
        for sample in [
            json!({"type":"watch","folder":"Archive","mailAccountId":-1}),
            json!({"type":"presence","active":true,"visible":null,"subscriptionId":"a".repeat(64)}),
            json!({"type":"subscribe","topics":["system","ai-usage"]}),
            json!({"type":"ping"}),
        ] {
            let message: LiveClientMessage = serde_json::from_value(sample.clone())?;
            assert_eq!(serde_json::to_value(message)?, sample);
        }
        assert!(
            serde_json::from_value::<LiveClientMessage>(json!({"type":"resume","cursor":4}))
                .is_err()
        );
        Ok(())
    }
}
