use std::{
    collections::HashMap,
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};

use anyhow::{Context, Result};
use riverqueue::migrate::SqliteMigrator;
use sha2::{Digest, Sha256};
use sqlx::{
    ConnectOptions, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};
use tokio::sync::Mutex;

pub struct Mailbox {
    pub db: SqlitePool,
}

#[derive(Clone)]
pub struct Store {
    pub server: SqlitePool,
    root: PathBuf,
    access: Arc<File>,
    // Idle cache entries must not keep a shared lease alive.
    mailboxes: Arc<Mutex<HashMap<i64, Weak<Mailbox>>>>,
}

pub(crate) fn private_dir(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(path)?;
    Ok(())
}

pub async fn lock_server(root: &Path) -> Result<std::fs::File> {
    lock_role(root, "server").await
}

pub async fn lock_role(root: &Path, role: &str) -> Result<std::fs::File> {
    private_dir(root)?;
    let file = lock_file(root, role)?;
    file.try_lock().with_context(|| {
        format!("could not lock the data directory for {role}; another Postroom {role} may already be running")
    })?;
    Ok(file)
}

fn lock_file(root: &Path, role: &str) -> Result<std::fs::File> {
    let mut options = File::options();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600).custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
    }
    let lock = options.open(root.join(format!("{role}.lock")))?;
    anyhow::ensure!(
        lock.metadata()?.is_file(),
        "The storage lock is not a regular file."
    );
    Ok(lock)
}

pub(crate) fn lock_offline(root: &Path) -> Result<Vec<File>> {
    let mut locks = Vec::new();
    for role in ["storage", "server", "queue", "cron", "migration"] {
        let lock = lock_file(root, role)?;
        lock.try_lock()
            .context("The data directory is busy. Stop Postroom services and CLI operations before backing up.")?;
        locks.push(lock);
    }
    Ok(locks)
}

/// Statements slower than this log a warning with their SQL (never their bound values):
/// `POSTROOM_SLOW_QUERY_MS` milliseconds, 1000 by default. Sync reads whole folders in a few
/// hundred milliseconds; a lower value finds slow queries while profiling.
fn slow_query() -> Duration {
    let ms = std::env::var("POSTROOM_SLOW_QUERY_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1000);
    Duration::from_millis(ms)
}

/// Refreshes the query planner's statistics for tables that never had them or have changed much.
/// Without them SQLite can scan every message copy for a folder of 20 (the Drafts count did).
/// `analysis_limit` samples each index, so a first run takes about 40 ms on a 5 GB mailbox and a
/// repeat run a few milliseconds.
pub(crate) async fn optimize(db: &SqlitePool) -> Result<()> {
    sqlx::raw_sql("PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;")
        .execute(db)
        .await?;
    Ok(())
}

fn connect_options(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5))
        .log_statements(log::LevelFilter::Off)
        .log_slow_statements(log::LevelFilter::Warn, slow_query())
}

impl Store {
    pub async fn open(root: PathBuf) -> Result<Self> {
        private_dir(&root)?;
        let access = Arc::new(lock_file(&root, "storage")?);
        access
            .try_lock_shared()
            .context("The data directory is locked for offline backup.")?;
        let migration_lock = lock_file(&root, "migration")?;
        let _migration_lock = tokio::task::spawn_blocking(move || {
            migration_lock.lock()?;
            Ok::<_, std::io::Error>(migration_lock)
        })
        .await??;
        let server_access = access.clone();
        let server = SqlitePoolOptions::new()
            .max_connections(6)
            .after_connect(move |_, _| {
                let _ = &server_access;
                Box::pin(async { Ok(()) })
            })
            .connect_with(connect_options(&root.join("server.sqlite")).create_if_missing(true))
            .await?;
        SqliteMigrator::new(server.clone()).migrate_up().await?;
        sqlx::migrate!("./migrations/server").run(&server).await?;
        Ok(Self {
            server,
            root,
            access,
            mailboxes: Default::default(),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub async fn migrate_user_databases(&self) -> Result<usize> {
        let users: Vec<i64> = sqlx::query_scalar("SELECT id FROM users")
            .fetch_all(&self.server)
            .await?;
        let mut migrated = 0;
        for id in users {
            if self
                .existing_mailbox(id)
                .await
                .with_context(|| format!("migrate user {id}"))?
                .is_some()
            {
                migrated += 1;
            }
        }
        Ok(migrated)
    }

    fn mailbox_directory(&self, user: i64) -> PathBuf {
        self.root.join("users").join(user.to_string())
    }

    pub async fn mailbox(&self, user: i64) -> Result<Arc<Mailbox>> {
        self.open_mailbox(user, false)
            .await?
            .context("user mailbox unavailable")
    }

    pub(crate) async fn existing_mailbox(&self, user: i64) -> Result<Option<Arc<Mailbox>>> {
        self.open_mailbox(user, true).await
    }

    async fn mailbox_allowed(&self, user: i64) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=? AND purge_requested_at IS NULL)",
        )
        .bind(user)
        .fetch_one(&self.server)
        .await?)
    }

    fn mailbox_lease(&self, user: i64) -> Result<std::fs::File> {
        // The lock file must keep the same identity across directory removal.
        let directory = self.root.join("mailbox-leases");
        private_dir(&directory)?;
        lock_file(&directory, &user.to_string())
    }

    async fn cached_mailbox(&self, user: i64) -> Option<Arc<Mailbox>> {
        self.mailboxes.lock().await.get(&user)?.upgrade()
    }

    async fn open_mailbox(&self, user: i64, existing_only: bool) -> Result<Option<Arc<Mailbox>>> {
        let directory = self.mailbox_directory(user);
        let database = directory.join("postroom.sqlite");
        if existing_only && !tokio::fs::try_exists(&database).await? {
            return Ok(None);
        }
        let cached = self.cached_mailbox(user).await;
        if !self.mailbox_allowed(user).await? {
            return Ok(None);
        }
        if cached.is_some() {
            return Ok(cached);
        }

        let lease = self.mailbox_lease(user)?;
        match lease.try_lock_shared() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        if !self.mailbox_allowed(user).await? {
            return Ok(None);
        }
        private_dir(&directory)?;
        let migration = lock_file(&directory, "migration")?;
        let _migration = tokio::task::spawn_blocking(move || {
            migration.lock()?;
            Ok::<_, std::io::Error>(migration)
        })
        .await??;
        if !self.mailbox_allowed(user).await? {
            return Ok(None);
        }
        if let Some(mailbox) = self.cached_mailbox(user).await {
            return Ok(Some(mailbox));
        }
        if !existing_only {
            // Only the lease holder creates the file. Pool connections always
            // open an existing database, including after a cancelled operation.
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&database)?;
        }
        let access = self.access.clone();
        let db = SqlitePoolOptions::new()
            .max_connections(3)
            .after_connect(move |_, _| {
                // Keep both leases until every pool reference is released.
                let _ = (&access, &lease);
                Box::pin(async { Ok(()) })
            })
            .connect_with(connect_options(&database))
            .await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        optimize(&db).await?;
        let mailbox = Arc::new(Mailbox { db });
        let mut mailboxes = self.mailboxes.lock().await;
        mailboxes.retain(|_, entry| entry.strong_count() > 0);
        mailboxes.insert(user, Arc::downgrade(&mailbox));
        Ok(Some(mailbox))
    }

    pub(crate) async fn purge_mailbox(&self, user: i64) -> Result<()> {
        let lease = self.mailbox_lease(user)?;
        match lease.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
            Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        // A deleted account keeps its row, marked for purging, until its files are gone.
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=? AND purge_requested_at IS NOT NULL)",
        )
        .bind(user)
        .fetch_one(&self.server)
        .await?;
        if !pending {
            return Ok(());
        }
        let directory = self.mailbox_directory(user);
        let _lease = tokio::task::spawn_blocking(move || {
            match std::fs::remove_dir_all(&directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            // Persist directory removal before retiring the durable purge intent.
            #[cfg(unix)]
            if let Some(parent) = directory.parent() {
                match std::fs::File::open(parent) {
                    Ok(parent) => parent.sync_all()?,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(lease)
        })
        .await??;
        let mut tx = self.server.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM river_job WHERE json_extract(args,'$.user_id')=?")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM users WHERE id=? AND purge_requested_at IS NOT NULL")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Create a test user who cannot sign in (`<name>@example.test`) and return their id.
    #[cfg(test)]
    pub async fn provision(&self, name: &str) -> Result<i64> {
        Ok(sqlx::query_scalar(
            "INSERT INTO users(email,name,role,password_hash,password_changed_at,created_at)
             VALUES (?||'@example.test',?,'user','$argon2id$fixture',0,0)
             ON CONFLICT(email) DO UPDATE SET name=excluded.name RETURNING id",
        )
        .bind(name)
        .bind(name)
        .fetch_one(&self.server)
        .await?)
    }
}

pub fn token_digest(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}
