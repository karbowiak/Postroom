pub(crate) mod reconcile;
#[cfg(test)]
mod tests;
pub(crate) mod transport;
mod view;
mod watch;

use std::fs::{File, OpenOptions, TryLockError};

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

use crate::{db::accounts, storage::Store};

pub(crate) use view::{clear_view_interest, refresh_view_interest, set_view_interest};
pub use watch::supervise_idle;

#[derive(Clone)]
pub(crate) struct Connection {
    pub host: String,
    pub port: u16,
    pub security: String,
    pub username: String,
}

pub(crate) struct Service {
    pub id: i64,
    pub generation: i64,
    pub connection: Connection,
    account: accounts::Account,
    pub folder_overrides: String,
}

pub(crate) struct ServiceSummary {
    pub id: i64,
    pub provider: String,
    pub label: String,
    pub email: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub last_attempt_at: Option<i64>,
    pub last_synced_at: Option<i64>,
    pub sync_error: Option<String>,
    pub idle_state: Option<String>,
}

pub(crate) struct Setup {
    pub provider: Option<String>,
    pub label: String,
    pub email: String,
    pub server: Option<String>,
    pub port: Option<u16>,
    pub security: Option<String>,
    pub user: String,
    pub password: Option<String>,
}

/// Special folder paths on the IMAP server. Omit a role to use automatic discovery.
#[derive(Clone, Default, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct FolderOverrides {
    #[serde(skip_serializing_if = "Option::is_none")]
    archive: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    drafts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    junk: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trash: Option<String>,
}

impl FolderOverrides {
    pub(crate) fn for_role(&self, role: &str) -> Option<&str> {
        match role {
            "archive" => self.archive.as_deref(),
            "drafts" => self.drafts.as_deref(),
            "junk" => self.junk.as_deref(),
            "sent" => self.sent.as_deref(),
            "trash" => self.trash.as_deref(),
            _ => None,
        }
    }

    pub(crate) fn valid(&self) -> bool {
        let mut seen = std::collections::BTreeSet::new();
        self.paths().all(|(_, path)| {
            !path.is_empty()
                && path.len() <= 512
                && !has_controls(path)
                && !path.eq_ignore_ascii_case("INBOX")
                && seen.insert(path)
        })
    }

    pub(crate) fn paths(&self) -> impl Iterator<Item = (&'static str, &str)> {
        ["archive", "drafts", "junk", "sent", "trash"]
            .into_iter()
            .filter_map(|role| self.for_role(role).map(|path| (role, path)))
    }
}

pub(crate) struct Settings {
    pub(crate) provider: String,
    label: String,
    email: String,
    pub connection: Connection,
    pub password: Option<String>,
}

impl Setup {
    pub fn validate(self) -> Result<Settings> {
        let provider = self.provider.unwrap_or_else(|| "imap".into());
        let preset = match provider.as_str() {
            "imap" => None,
            "icloud" => Some("imap.mail.me.com"),
            "fastmail" => Some("imap.fastmail.com"),
            "gmail" => Some("imap.gmail.com"),
            "yahoo" => Some("imap.mail.yahoo.com"),
            _ => anyhow::bail!("Unknown IMAP provider."),
        };
        let address = self
            .server
            .as_deref()
            .or(preset)
            .context("Enter an IMAP host.")?
            .trim();
        let (host, address_port, address_security) = parse_server(address)?;
        crate::outbound::check_host(&host)
            .map_err(|_| anyhow::anyhow!("IMAP host is not allowed."))?;
        let security = self.security.unwrap_or_else(|| address_security.into());
        let default_port = match security.as_str() {
            "tls" => 993,
            "starttls" => 143,
            _ => anyhow::bail!("Use TLS or STARTTLS for IMAP."),
        };
        let port = self.port.or(address_port).unwrap_or(default_port);
        ensure!(port != 0, "Enter a valid IMAP port.");
        let username = self.user.trim().to_owned();
        let label = self.label.trim().to_owned();
        let email = match self.email.trim() {
            "" if username.contains('@') => username.clone(),
            value => value.to_owned(),
        };
        ensure!(
            !username.is_empty() && username.len() <= 320 && !has_controls(&username),
            "Enter a valid IMAP username."
        );
        ensure!(
            label.len() <= 100
                && email.len() <= 320
                && !has_controls(&label)
                && !has_controls(&email),
            "The email or label is invalid."
        );
        ensure!(
            self.password.as_ref().is_none_or(|value| {
                !value.is_empty() && value.len() <= 1024 && !has_controls(value)
            }),
            "Enter a valid IMAP password."
        );
        Ok(Settings {
            provider,
            label,
            email,
            connection: Connection {
                host,
                port,
                security,
                username,
            },
            password: self.password,
        })
    }
}

fn parse_server(address: &str) -> Result<(String, Option<u16>, &'static str)> {
    ensure!(
        address.len() <= 512 && !has_controls(address),
        "The IMAP address is invalid."
    );
    if let Ok(ip) = address.parse::<std::net::IpAddr>() {
        return Ok((ip.to_string(), None, "tls"));
    }
    let url = if address.contains("://") {
        url::Url::parse(address)
    } else {
        url::Url::parse(&format!("imaps://{address}"))
    }
    .map_err(|_| anyhow::anyhow!("The IMAP address is invalid."))?;
    let security = match url.scheme() {
        "imap" => "starttls",
        "imaps" => "tls",
        _ => anyhow::bail!("Use an IMAP address."),
    };
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.path(), "" | "/"),
        "Use an IMAP hostname without credentials or a path."
    );
    let raw = url
        .host_str()
        .context("Enter an IMAP host.")?
        .trim_end_matches('.');
    let host = match url::Host::parse(raw) {
        Ok(url::Host::Domain(domain)) => domain.to_ascii_lowercase(),
        Ok(url::Host::Ipv4(address)) => address.to_string(),
        Ok(url::Host::Ipv6(address)) => address.to_string(),
        Err(_) => anyhow::bail!("The IMAP host is invalid."),
    };
    Ok((host, url.port(), security))
}

fn has_controls(value: &str) -> bool {
    value.chars().any(char::is_control)
}

impl Service {
    pub fn password(&self, store: &Store, user: i64) -> Result<String> {
        let decoded = accounts::open_secret(store, user, &self.account)?;
        Ok(String::from_utf8(decoded)?)
    }

    /// Signs in to the provider with the stored password.
    pub(crate) async fn login(&self, store: &Store, user: i64) -> Result<transport::ImapSession> {
        let password = self.password(store, user)?;
        transport::login(&self.connection, &password).await
    }
}

/// Signs in to an account, refusing it when it was removed or changed since `generation`.
pub(crate) async fn login_at(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    account: i64,
    generation: i64,
) -> Result<transport::ImapSession> {
    service(db, account)
        .await?
        .filter(|service| service.generation == generation)
        .context("IMAP account changed")?
        .login(store, user)
        .await
}

pub(crate) async fn service(db: &SqlitePool, id: i64) -> Result<Option<Service>> {
    let mut conn = db.acquire().await?;
    let Some(account) = accounts::get(&mut conn, id)
        .await?
        .filter(|a| a.kind == accounts::Kind::Mail)
    else {
        return Ok(None);
    };
    let folder_overrides: String = sqlx::query_scalar(
        "SELECT json_group_object(role_override,path) FROM folders
         WHERE account_id=? AND role_override IS NOT NULL AND role_override<>'none'",
    )
    .bind(id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Some(Service {
        id,
        generation: account.generation,
        connection: Connection {
            host: account.host.clone().context("missing IMAP host")?,
            port: account.port.context("missing IMAP port")?,
            security: match account.security.context("missing IMAP security")? {
                accounts::Security::Tls => "tls",
                accounts::Security::Starttls => "starttls",
            }
            .to_owned(),
            username: account.username.clone().context("missing IMAP username")?,
        },
        account,
        folder_overrides,
    }))
}

pub(crate) async fn summaries(db: &mut SqliteConnection) -> Result<Vec<ServiceSummary>> {
    Ok(accounts::list_kind(db, accounts::Kind::Mail)
        .await?
        .into_iter()
        .map(|account| {
            let idle_state = account.current_idle_state();
            ServiceSummary {
                id: account.id,
                provider: account.provider.unwrap_or_else(|| "imap".into()),
                label: account.label,
                email: account.email.unwrap_or_default(),
                host: account.host.unwrap_or_default(),
                port: account.port.unwrap_or_default(),
                username: account.username.unwrap_or_default(),
                last_attempt_at: account.last_attempt_at,
                last_synced_at: account.last_synced_at,
                sync_error: account.last_error,
                idle_state,
            }
        })
        .collect())
}

pub(crate) async fn verify(connection: &Connection, password: &str) -> Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(40), async {
        let mut session = transport::login(connection, password).await?;
        transport::examine(&mut session, "INBOX").await?;
        Ok(())
    })
    .await
    .context("IMAP verification timed out")?
}

pub(crate) async fn create(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    settings: &Settings,
    password: &str,
) -> Result<i64> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let connection = &settings.connection;
    let id = accounts::insert(
        &mut tx,
        store,
        user,
        accounts::NewAccount {
            kind: Some(accounts::Kind::Mail),
            provider: (settings.provider != "imap").then_some(&settings.provider),
            label: &settings.label,
            email: Some(&settings.email),
            host: Some(&connection.host),
            port: Some(connection.port),
            security: Some(match connection.security.as_str() {
                "tls" => accounts::Security::Tls,
                "starttls" => accounts::Security::Starttls,
                _ => anyhow::bail!("Unknown IMAP security"),
            }),
            username: Some(&connection.username),
            password: Some(password.as_bytes()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(id)
}

pub(crate) async fn active_users(store: &Store) -> Result<Vec<i64>> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM users WHERE disabled_at IS NULL AND purge_requested_at IS NULL ORDER BY id",
    )
    .fetch_all(&store.server)
    .await?)
}

pub(crate) async fn active_user(store: &Store, user: i64) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND purge_requested_at IS NULL)",
    )
    .bind(user)
    .fetch_one(&store.server)
    .await?)
}

/// Delete messages that have had no folder copy for seven days. Cron calls it per user. Each
/// message takes its source, attachments, search text and embeddings with it, so a statement
/// deletes a batch: a folder of thousands deleted elsewhere does not hold the write lock for them
/// all at once.
pub(crate) async fn purge_orphans(db: &SqlitePool) -> Result<u64> {
    const BATCH: u64 = 100;
    let mut purged = 0;
    loop {
        let deleted = sqlx::query(
            "DELETE FROM messages WHERE id IN (SELECT id FROM messages
               WHERE orphaned_at < unixepoch() - 7 * 86400
                 AND NOT EXISTS (SELECT 1 FROM placements WHERE message_id=messages.id) LIMIT ?)",
        )
        .bind(BATCH as i64)
        .execute(db)
        .await?
        .rows_affected();
        purged += deleted;
        if deleted < BATCH {
            return Ok(purged);
        }
    }
}

pub(crate) enum RawSource {
    Ready { service_id: i64, bytes: Vec<u8> },
    Missing,
    Unavailable,
    TooLarge,
}

/// Read a bounded source from a tenant DB with its current folder UIDVALIDITY.
pub(crate) async fn raw_source(
    db: &SqlitePool,
    message: i64,
    max_bytes: usize,
) -> Result<RawSource> {
    let limit = i64::try_from(max_bytes).unwrap_or(i64::MAX);
    let row: Option<(i64, bool, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT f.account_id,coalesce(length(s.raw),m.size)>?,
           CASE WHEN length(s.raw)<=? THEN s.raw END
         FROM messages m JOIN placements p ON p.message_id=m.id
         JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
         LEFT JOIN message_sources s ON s.message_id=m.id
         WHERE m.id=? AND f.selectable ORDER BY p.id LIMIT 1",
    )
    .bind(limit)
    .bind(limit)
    .bind(message)
    .fetch_optional(db)
    .await?;
    Ok(match row {
        None => RawSource::Missing,
        Some((_, true, _)) => RawSource::TooLarge,
        Some((_, false, None)) => RawSource::Unavailable,
        Some((service_id, false, Some(bytes))) => RawSource::Ready { service_id, bytes },
    })
}

/// What one sync job reads from the mail server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SyncScope {
    /// Every folder: a request, such as Sync now, a new or changed account, or a sign-in. A folder
    /// is read from its CONDSTORE changes where the server has them, else in full.
    Account,
    /// The scheduled check of every folder. Each folder's STATUS decides whether it is read, so an
    /// unchanged folder costs one command until its daily full pass.
    Check,
    /// One folder, by ID: an IDLE notification or a watch starting on a watched folder.
    Folder(i64),
}

impl SyncScope {
    /// Whether a sync job of this scope also reads what a job of `other` would.
    pub(crate) fn covers(self, other: Self) -> bool {
        match self {
            Self::Account => true,
            // A check skips a folder whose STATUS is unchanged, so it misses flag changes on a
            // server without CONDSTORE: it stands in only for another check.
            Self::Check => other == Self::Check,
            Self::Folder(_) => self == other,
        }
    }

    /// The scope's name in logs, which never name a folder.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Account => "account",
            Self::Check => "check",
            Self::Folder(_) => "folder",
        }
    }
}

/// How often the scheduled check of every folder runs, in seconds, unless the account sets its own
/// interval: every 15 minutes while IDLE keeps the Inbox and Junk current in between, and every 5
/// minutes while the account's IDLE connection is down or the server has no IDLE.
const CHECK_INTERVAL: i64 = 15 * 60;
const POLL_INTERVAL: i64 = 5 * 60;

#[derive(Default)]
pub(crate) struct SyncStats {
    pub folders_discovered: usize,
    pub folders_synced: usize,
    pub messages_remote: i64,
    pub messages_imported: usize,
    /// The pass listed the folders and visited every one, not only the folder a job named.
    pub every_folder: bool,
}

fn lock_file(store: &Store, user: i64, service: i64, suffix: &str) -> Result<File> {
    let path = store
        .root()
        .join("users")
        .join(user.to_string())
        .join(format!("imap-{service}.{suffix}"));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn try_exclusive(file: File) -> Result<Option<File>> {
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Open the user mailbox before acquiring its cross-process provider lock.
/// The returned file holds the lock until dropped.
pub(crate) fn try_service_lock(store: &Store, user: i64, service: i64) -> Result<Option<File>> {
    try_exclusive(lock_file(store, user, service, "lock")?)
}

/// How often a waiting caller retries the account lock.
const LOCK_RETRY: std::time::Duration = std::time::Duration::from_millis(100);
/// How long a person's request waits for the account before it answers that the account is busy.
pub(crate) const INTERACTIVE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Announces a person waiting for the account until the returned file is dropped: a running sync
/// hands over the account lock at its next folder. Any number of callers can wait at once.
pub(crate) fn announce_waiter(store: &Store, user: i64, service: i64) -> Result<File> {
    let intent = lock_file(store, user, service, "wait")?;
    match intent.try_lock_shared() {
        Ok(()) | Err(TryLockError::WouldBlock) => Ok(intent),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Takes the account lock for a person, waiting up to `wait` while a sync holds it: the sync
/// hands it over at its next folder (SyncLock::yield_to_waiters), so a long sync of a large
/// mailbox does not hold up a click. Another person's action holding the account answers None.
pub(crate) async fn wait_service_lock(
    store: &Store,
    user: i64,
    service: i64,
    wait: std::time::Duration,
) -> Result<Option<File>> {
    let _intent = announce_waiter(store, user, service)?;
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        if let Some(lock) = try_service_lock(store, user, service)? {
            return Ok(Some(lock));
        }
        if !sync_running(store, user, service)? || tokio::time::Instant::now() >= deadline {
            return Ok(None);
        }
        tokio::time::sleep(LOCK_RETRY).await;
    }
}

fn sync_running(store: &Store, user: i64, service: i64) -> Result<bool> {
    Ok(try_exclusive(lock_file(store, user, service, "sync")?)?.is_none())
}

/// A sync's hold on an account: the account lock, given up between folders while a person waits,
/// and a sync lock kept throughout so no second sync starts in that gap.
pub(crate) struct SyncLock {
    store: Store,
    user: i64,
    service: i64,
    account: Option<File>,
    _sync: File,
    wait: File,
}

impl SyncLock {
    /// None when another sync, an action or a waiting person has the account.
    pub(crate) fn try_acquire(store: &Store, user: i64, service: i64) -> Result<Option<Self>> {
        let Some(sync) = try_exclusive(lock_file(store, user, service, "sync")?)? else {
            return Ok(None);
        };
        let wait = lock_file(store, user, service, "wait")?;
        let lock = Self {
            store: store.clone(),
            user,
            service,
            account: None,
            _sync: sync,
            wait,
        };
        if lock.waiting()? {
            return Ok(None);
        }
        let Some(account) = try_service_lock(store, user, service)? else {
            return Ok(None);
        };
        Ok(Some(Self {
            account: Some(account),
            ..lock
        }))
    }

    fn waiting(&self) -> Result<bool> {
        match self.wait.try_lock() {
            Ok(()) => {
                self.wait.unlock()?;
                Ok(false)
            }
            Err(TryLockError::WouldBlock) => Ok(true),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }

    /// Between folders: if a person is waiting for the account, release it until they are done.
    pub(crate) async fn yield_to_waiters(&mut self) -> Result<()> {
        if !self.waiting()? {
            return Ok(());
        }
        self.account = None;
        loop {
            tokio::time::sleep(LOCK_RETRY).await;
            if !self.waiting()?
                && let Some(account) = try_service_lock(&self.store, self.user, self.service)?
            {
                self.account = Some(account);
                return Ok(());
            }
        }
    }
}

pub(crate) async fn sync(
    store: &Store,
    user: i64,
    id: i64,
    generation: i64,
    scope: SyncScope,
    lock: &mut SyncLock,
) -> Result<Option<SyncStats>> {
    if !active_user(store, user).await? {
        return Ok(None);
    }
    let mailbox = store.mailbox(user).await?;
    let Some(service) = service(&mailbox.db, id)
        .await?
        .filter(|s| s.generation == generation)
    else {
        return Ok(None);
    };
    // A pass of every folder also sets when the next scheduled check is due; one folder does not.
    let every_folder = !matches!(scope, SyncScope::Folder(_));
    let interval = if service.account.current_idle_state().as_deref() == Some("idle") {
        CHECK_INTERVAL
    } else {
        POLL_INTERVAL
    };
    if !accounts::start_mail_sync(
        &mut *mailbox.db.acquire().await?,
        id,
        generation,
        every_folder.then_some(interval),
    )
    .await?
    {
        return Ok(None);
    }
    let result = tokio::time::timeout(std::time::Duration::from_secs(8 * 60), async {
        let password = service
            .password(store, user)
            .context("IMAP credential unavailable")?;
        let mut session = transport::login(&service.connection, &password)
            .await
            .context("IMAP connection or login failed")?;
        drop(password);
        reconcile::run(&mailbox.db, &service, &mut session, Some(lock), scope)
            .await
            .context("IMAP folder reconciliation did not finish")
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("IMAP synchronization timed out")));
    let error = result.as_ref().err().map(ToString::to_string);
    if !accounts::finish_mail_sync(
        &mut *mailbox.db.acquire().await?,
        id,
        generation,
        error.as_deref(),
    )
    .await?
    {
        return Ok(None);
    }
    let stats = match result {
        Ok(stats) => stats,
        // Queue history must never include provider-supplied diagnostic text; the log gets the
        // failure's category.
        Err(error) => {
            let failure = crate::logging::Failure::of(&error);
            tracing::warn!(user_id = user, service_id = id, %failure, "IMAP sync failed");
            return Err(anyhow::anyhow!("IMAP synchronization did not finish"));
        }
    };
    if !stats.every_folder {
        // One folder says nothing about the others: actions and keywords settle at the next
        // pass of every folder.
        return Ok(Some(stats));
    }
    // The index now shows the server, so interrupted mail actions on this account can settle.
    if crate::mail_actions::settle_uncertain(&mailbox.db, id)
        .await
        .is_err()
    {
        tracing::warn!(
            user_id = user,
            service_id = id,
            "settling interrupted mail actions failed"
        );
    }
    // With keyword mirroring on, Postroom's keywords on the server read back as tags.
    if crate::search_ai::classifier::labels::adopt_keywords(&mailbox.db, id)
        .await
        .is_err()
    {
        tracing::warn!(
            user_id = user,
            service_id = id,
            "reading Postroom keywords back as tags failed"
        );
    }
    Ok(Some(stats))
}
