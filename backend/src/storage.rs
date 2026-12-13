use std::{
    collections::HashMap,
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex as StdMutex, Once, Weak},
    time::Duration,
};

use anyhow::{Context, Result};
use riverqueue::migrate::SqliteMigrator;
use sha2::{Digest, Sha256};
use sqlx::{
    ConnectOptions, Connection, SqliteConnection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};
use tokio::sync::Mutex;

use crate::{
    encryption::{self, DatabaseKey},
    secrets,
};

pub struct Mailbox {
    pub db: SqlitePool,
}

/// The stores' server pools and the mailboxes in use: the process closes their connections before
/// it exits. SQLCipher frees a database's cipher state as its connection closes, and a connection
/// that a pool's worker thread closes while the process exits can crash it there. Both lists hold
/// them weakly: a pool nobody holds closed as its last handle dropped, and with it the data
/// directory's lease.
static SERVERS: LazyLock<StdMutex<Vec<Weak<SqlitePool>>>> = LazyLock::new(Default::default);
static MAILBOXES: LazyLock<StdMutex<Vec<Weak<Mailbox>>>> = LazyLock::new(Default::default);

/// Closes every database connection the process still has open. The process calls it before it
/// exits.
pub async fn close_all() {
    let servers: Vec<Weak<SqlitePool>> =
        std::mem::take(&mut *SERVERS.lock().unwrap_or_else(|e| e.into_inner()));
    let mailboxes: Vec<Weak<Mailbox>> =
        std::mem::take(&mut *MAILBOXES.lock().unwrap_or_else(|e| e.into_inner()));
    for mailbox in mailboxes.iter().filter_map(Weak::upgrade) {
        mailbox.db.close().await;
    }
    for pool in servers.iter().filter_map(Weak::upgrade) {
        pool.close().await;
    }
}

/// Makes every connection the process opens carry sqlite-vec: its functions and `vec0` tables
/// (the vector index of semantic search). SQLite is SQLCipher's build (Cargo.toml), which reads
/// and writes ordinary SQLite files until a database has a key.
pub(crate) fn register_extensions() {
    static REGISTERED: Once = Once::new();
    type EntryPoint = unsafe extern "C" fn(
        *mut libsqlite3_sys::sqlite3,
        *mut *mut std::ffi::c_char,
        *const libsqlite3_sys::sqlite3_api_routines,
    ) -> std::ffi::c_int;
    REGISTERED.call_once(|| {
        // SAFETY: the C function `sqlite3_vec_init` is an SQLite extension entry point with
        // exactly this signature; the sqlite-vec crate only declares it without arguments.
        // `sqlite3_auto_extension` calls it with these arguments for each new connection.
        let status = unsafe {
            libsqlite3_sys::sqlite3_auto_extension(Some(
                std::mem::transmute::<*const (), EntryPoint>(
                    sqlite_vec::sqlite3_vec_init as *const (),
                ),
            ))
        };
        assert_eq!(status, libsqlite3_sys::SQLITE_OK, "register sqlite-vec");
    });
}

#[derive(Clone)]
pub struct Store {
    pub server: SqlitePool,
    root: PathBuf,
    access: Arc<File>,
    // Idle cache entries must not keep a shared lease alive.
    mailboxes: Arc<Mutex<HashMap<i64, Weak<Mailbox>>>>,
    // The server pool as `close_all` finds it, for as long as a clone of this store lives.
    _open: Arc<SqlitePool>,
    // Whether the server database is encrypted, and so each new mailbox.
    encrypted: bool,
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

/// Takes `role`'s lock unless another holder has it: `None` then, without waiting.
pub(crate) fn try_lock_role(root: &Path, role: &str) -> Result<Option<File>> {
    private_dir(root)?;
    let file = lock_file(root, role)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Whether a process holds `role`'s lock now. Checks with a shared lock, released at once.
pub(crate) fn role_locked(root: &Path, role: &str) -> Result<bool> {
    private_dir(root)?;
    let file = lock_file(root, role)?;
    match file.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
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

/// The data directory to this process alone, for converting its databases: every process that
/// opens the store holds the storage lock shared.
pub(crate) fn lock_exclusive(root: &Path) -> Result<File> {
    let lock = lock_file(root, "storage")?;
    lock.try_lock().context(
        "Another Postroom process has the data directory open. Stop it to convert the databases.",
    )?;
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

fn connect_options(path: &Path, key: Option<&DatabaseKey>) -> SqliteConnectOptions {
    register_extensions();
    let options = SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5))
        .log_statements(log::LevelFilter::Off)
        .log_slow_statements(log::LevelFilter::Warn, slow_query());
    // An encrypted database is read only once a connection has its key (`after_connect`).
    match key {
        Some(_) => options,
        None => options.journal_mode(SqliteJournalMode::Wal),
    }
}

/// Opens an encrypted database once with its key before a pool does: a wrong master key fails here
/// with its reason, where a pool would retry until it timed out.
async fn check_key(options: &SqliteConnectOptions, key: Option<&DatabaseKey>) -> Result<()> {
    if key.is_some() {
        encryption::connect(options, key).await?.close().await?;
    }
    Ok(())
}

/// Unlocks a new connection of an encrypted database's pool and puts it in WAL mode, which plain
/// databases get from their options. Its page cache holds up to 64 MB: each page read past the
/// cache is decrypted again, and a search reads the 27 MB vector index of a 57,000-passage
/// mailbox (240 ms a search with this cache, 330 ms with SQLite's 8 MB).
async fn after_connect(conn: &mut SqliteConnection, key: Option<&DatabaseKey>) -> sqlx::Result<()> {
    if let Some(key) = key {
        encryption::unlock(conn, key).await?;
        sqlx::raw_sql("PRAGMA journal_mode = WAL; PRAGMA cache_size = -65536;")
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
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
        let path = root.join("server.sqlite");
        // New mailboxes follow the server database: encrypted when it is.
        let encrypted = encryption::state(&path)? == encryption::State::Encrypted;
        let key = encrypted
            .then(|| -> Result<_> {
                Ok(Arc::new(DatabaseKey::server(
                    &secrets::existing_master_key(&root)?,
                )?))
            })
            .transpose()?;
        let options = connect_options(&path, key.as_deref()).create_if_missing(true);
        check_key(&options, key.as_deref()).await?;
        let server = SqlitePoolOptions::new()
            .max_connections(6)
            .after_connect(move |conn, _| {
                let _ = &server_access;
                let key = key.clone();
                Box::pin(async move { after_connect(conn, key.as_deref()).await })
            })
            .connect_with(options)
            .await?;
        SqliteMigrator::new(server.clone()).migrate_up().await?;
        sqlx::migrate!("./migrations/server").run(&server).await?;
        let open = Arc::new(server.clone());
        {
            let mut servers = SERVERS.lock().unwrap_or_else(|e| e.into_inner());
            servers.retain(|entry| entry.strong_count() > 0);
            servers.push(Arc::downgrade(&open));
        }
        Ok(Self {
            server,
            root,
            access,
            _open: open,
            encrypted,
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
        let encrypted = match encryption::state(&database)? {
            encryption::State::New => self.encrypted,
            state => state == encryption::State::Encrypted,
        };
        let key = encrypted
            .then(|| -> Result<_> {
                Ok(Arc::new(DatabaseKey::mailbox(
                    &secrets::existing_master_key(&self.root)?,
                    user,
                )?))
            })
            .transpose()?;
        let options = connect_options(&database, key.as_deref());
        check_key(&options, key.as_deref()).await?;
        let access = self.access.clone();
        let db = SqlitePoolOptions::new()
            .max_connections(3)
            .after_connect(move |conn, _| {
                // Keep both leases until every pool reference is released.
                let _ = (&access, &lease);
                let key = key.clone();
                Box::pin(async move { after_connect(conn, key.as_deref()).await })
            })
            .connect_with(options)
            .await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        optimize(&db).await?;
        let mailbox = Arc::new(Mailbox { db });
        {
            let mut open = MAILBOXES.lock().unwrap_or_else(|e| e.into_inner());
            open.retain(|entry| entry.strong_count() > 0);
            open.push(Arc::downgrade(&mailbox));
        }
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

#[cfg(test)]
mod tests {
    use std::io::Read as _;

    use super::*;

    #[tokio::test]
    async fn connections_are_sqlcipher_with_sqlite_vec_and_files_stay_plain_without_a_key()
    -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().to_owned()).await?;
        let user = store.provision("vectors").await?;
        let mailbox = store.mailbox(user).await?;
        let cipher: String = sqlx::query_scalar("PRAGMA cipher_version")
            .fetch_one(&mailbox.db)
            .await?;
        assert!(!cipher.is_empty(), "SQLite is SQLCipher's build");
        // sqlite-vec is on every pooled connection: a vec0 table and its nearest-neighbour search.
        sqlx::raw_sql(
            "CREATE VIRTUAL TABLE probe USING vec0(id INTEGER PRIMARY KEY, bits bit[16]);
             INSERT INTO probe(id, bits) VALUES (1, vec_quantize_binary('[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1]')),
                                               (2, vec_quantize_binary('[-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1]'));",
        )
        .execute(&mailbox.db)
        .await?;
        let mut connections = Vec::new();
        for _ in 0..3 {
            connections.push(mailbox.db.acquire().await?);
        }
        for conn in &mut connections {
            let nearest: i64 = sqlx::query_scalar(
                "SELECT id FROM probe WHERE bits MATCH vec_quantize_binary('[1,1,1,1,1,1,1,1,-1,1,1,1,1,1,1,1]') AND k = 1",
            )
            .fetch_one(&mut **conn)
            .await?;
            assert_eq!(nearest, 1);
        }
        drop(connections);
        // Without a key, the files are ordinary SQLite: data directories from before still open.
        for (db, path) in [
            (&store.server, root.path().join("server.sqlite")),
            (
                &mailbox.db,
                root.path()
                    .join("users")
                    .join(user.to_string())
                    .join("postroom.sqlite"),
            ),
        ] {
            sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
                .execute(db)
                .await?;
            let mut header = [0; 16];
            File::open(&path)?.read_exact(&mut header)?;
            assert_eq!(&header, b"SQLite format 3\0", "{}", path.display());
        }
        Ok(())
    }
}
