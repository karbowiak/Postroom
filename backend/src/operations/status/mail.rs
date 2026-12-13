use std::collections::HashMap;

use schemars::JsonSchema;
use serde::Serialize;
use sqlx::{FromRow, types::Json as SqlJson};

use crate::{
    imap,
    mail_grouped::{MailQueueCounts, VisibleMailSnapshot, queue_counts},
};

/// How the Inbox watcher of a mail account receives new mail: `idle` (an IMAP IDLE connection
/// is open), `polling` (the watcher checks the Inbox at intervals) or `disconnected` (the watcher
/// has no connection).
#[derive(Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailIdleState {
    Idle,
    Polling,
    Disconnected,
}

impl MailIdleState {
    fn observed(state: Option<&str>) -> Option<Self> {
        match state {
            Some("idle") => Some(Self::Idle),
            Some("polling") => Some(Self::Polling),
            Some("disconnected") => Some(Self::Disconnected),
            _ => None,
        }
    }
}

/// The combined Inbox watcher state of all mail accounts.
#[derive(Serialize, JsonSchema)]
struct MailLiveStatus {
    /// Best recent Inbox observation across accounts. Idle takes precedence over polling, then disconnected.
    /// Null means no current observation.
    state: Option<MailIdleState>,
    /// At least one account's Inbox watcher recently signed in to its IMAP server, so its state is `idle` or `polling`.
    connected: bool,
    /// At least one account has a recently confirmed Inbox IDLE connection, so its state is `idle`.
    idling: bool,
}

impl MailLiveStatus {
    fn read(accounts: &[MailAccountStatus]) -> Self {
        let state = [
            MailIdleState::Idle,
            MailIdleState::Polling,
            MailIdleState::Disconnected,
        ]
        .into_iter()
        .find(|state| {
            accounts
                .iter()
                .any(|account| account.idle_state == Some(*state))
        });
        Self {
            state,
            connected: matches!(state, Some(MailIdleState::Idle | MailIdleState::Polling)),
            idling: state == Some(MailIdleState::Idle),
        }
    }
}

/// Local message counts. The Inbox arrival hold briefly hides new Inbox messages.
#[derive(Clone, Copy, Default, FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailCounts {
    /// All messages in the local index, including temporarily held Inbox arrivals.
    indexed: i64,
    /// All unread messages in the local index.
    unread: i64,
    /// Indexed messages eligible for display after applying the Inbox arrival hold.
    visible_indexed: i64,
    /// Unread messages visible to the sidebar after applying the Inbox arrival hold.
    visible_unread: i64,
    /// Cached remote mailbox count from reconciliation. Zero is also the initial value.
    remote_count: i64,
}

impl MailCounts {
    fn add(&mut self, other: Self) {
        self.indexed += other.indexed;
        self.unread += other.unread;
        self.visible_indexed += other.visible_indexed;
        self.visible_unread += other.visible_unread;
        self.remote_count += other.remote_count;
    }
}

/// The local totals and sync state of one mail account.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailAccountStatus {
    /// Mail account ID.
    id: i64,
    /// Provider of the account, or `imap` when the account names none.
    provider: String,
    /// Account label, or the email address when the label is empty.
    label: String,
    /// Email address of the account.
    email: String,
    #[serde(flatten)]
    counts: MailCounts,
    /// Unix time in seconds of the most recent attempted account sync.
    last_attempt_at: Option<i64>,
    /// Unix time in seconds of the most recent successful account sync.
    last_synced_at: Option<i64>,
    /// Whether the last recorded sync outcome was an error.
    last_sync_failed: bool,
    /// Latest Inbox watcher state, or null when absent or stale.
    idle_state: Option<MailIdleState>,
}

/// The local totals and sync state of one folder.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailboxStatus {
    /// Folder ID.
    id: i64,
    /// ID of the mail account that holds the folder.
    mail_account_id: i64,
    /// Decoded mailbox path used by mail list requests.
    path: String,
    /// Hierarchy delimiter of the mailbox path, when the server reports one.
    delimiter: Option<String>,
    /// Whether the folder can hold messages.
    selectable: bool,
    /// Resolved role, including any saved folder override.
    role: Option<String>,
    /// The provider's normalized IMAP SPECIAL-USE role.
    special_use: Option<String>,
    #[serde(flatten)]
    #[sqlx(flatten)]
    counts: MailCounts,
    /// Unix time in seconds of the last successful folder reconciliation.
    last_synced_at: Option<i64>,
    /// Persisted for Inbox only. Null when absent, stale, or not tracked for this mailbox.
    #[sqlx(skip)]
    idle_state: Option<MailIdleState>,
}

#[derive(FromRow)]
struct FolderRow {
    #[sqlx(flatten)]
    mailbox: MailboxStatus,
    inbox: bool,
}

/// Local mail totals, accounts and folders.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MailStatus {
    /// Number of mail accounts.
    accounts: i64,
    /// Number of folders across all mail accounts.
    folders: i64,
    /// Raw local index count, including held arrivals.
    indexed_messages: i64,
    /// Unread messages in the local index, including held arrivals.
    unread_messages: i64,
    /// Indexed messages after applying the Inbox arrival hold.
    visible_messages: i64,
    /// Indexed unread messages after applying the Inbox arrival hold.
    visible_unread_messages: i64,
    /// Sum of cached remote folder counts.
    remote_messages: i64,
    /// Sidebar counts matching the unfiltered Drafts and Outbox lists.
    queues: MailQueueCounts,
    /// The combined Inbox watcher state.
    live: MailLiveStatus,
    /// Each mail account with its totals.
    mail_accounts: Vec<MailAccountStatus>,
    /// Each folder with its totals, ordered by account with the Inbox first.
    mailboxes: Vec<MailboxStatus>,
}

pub(super) async fn read(snapshot: &mut VisibleMailSnapshot) -> anyhow::Result<MailStatus> {
    let services = imap::summaries(&mut snapshot.db).await?;
    let rows: Vec<FolderRow> = sqlx::query_as(
        "WITH held AS MATERIALIZED (SELECT value AS id FROM json_each(?))
         SELECT f.id,f.account_id AS mail_account_id,f.name AS path,f.delimiter,f.selectable,NULLIF(coalesce(f.role_override,f.role),'none') AS role,f.special_use,
                f.message_count AS remote_count,f.synced_at AS last_synced_at,
                (f.selectable=1 AND f.path='INBOX' COLLATE NOCASE) AS inbox,
                count(p.id) AS indexed,coalesce(sum(p.seen=0),0) AS unread,
                count(p.id) FILTER(WHERE h.id IS NULL) AS visible_indexed,
                coalesce(sum(p.seen=0) FILTER(WHERE h.id IS NULL),0) AS visible_unread
         FROM folders f LEFT JOIN placements p ON p.folder_id=f.id AND p.uid_validity=f.uid_validity
         LEFT JOIN held h ON h.id=p.id
         GROUP BY f.id ORDER BY f.account_id,inbox DESC,f.name COLLATE NOCASE,f.id",
    )
    .bind(SqlJson(&snapshot.held))
    .fetch_all(&mut *snapshot.db)
    .await?;
    let mut totals: HashMap<i64, MailCounts> = HashMap::new();
    let mut total = MailCounts::default();
    let idle = services
        .iter()
        .map(|account| {
            (
                account.id,
                MailIdleState::observed(account.idle_state.as_deref()),
            )
        })
        .collect::<HashMap<_, _>>();
    let mailboxes: Vec<_> = rows
        .into_iter()
        .map(|row| {
            let mut mailbox = row.mailbox;
            if row.inbox {
                mailbox.idle_state = idle.get(&mailbox.mail_account_id).copied().flatten();
            }
            total.add(mailbox.counts);
            totals
                .entry(mailbox.mail_account_id)
                .or_default()
                .add(mailbox.counts);
            mailbox
        })
        .collect();
    let mail_accounts: Vec<_> = services
        .into_iter()
        .map(|service| {
            let label = if service.label.is_empty() {
                service.email.clone()
            } else {
                service.label
            };
            MailAccountStatus {
                id: service.id,
                provider: service.provider,
                label,
                email: service.email,
                counts: totals.remove(&service.id).unwrap_or_default(),
                last_attempt_at: service.last_attempt_at,
                last_synced_at: service.last_synced_at,
                last_sync_failed: service.sync_error.is_some(),
                idle_state: MailIdleState::observed(service.idle_state.as_deref()),
            }
        })
        .collect();
    let live = MailLiveStatus::read(&mail_accounts);
    Ok(MailStatus {
        accounts: mail_accounts.len() as i64,
        folders: mailboxes.len() as i64,
        indexed_messages: total.indexed,
        unread_messages: total.unread,
        visible_messages: total.visible_indexed,
        visible_unread_messages: total.visible_unread,
        remote_messages: total.remote_count,
        queues: queue_counts(snapshot).await?,
        live,
        mail_accounts,
        mailboxes,
    })
}
