//! Encryption at rest. Each database is either an ordinary SQLite file or SQLCipher's, encrypted
//! whole (its pages, journal and WAL) with a key of its own derived from the master key: one for
//! the server database and one per mailbox. A file's first bytes tell which: only a plain file
//! starts with SQLite's header. `POSTROOM_ENCRYPT_DATABASES` chooses: `true` encrypts, `false`
//! decrypts, and unset keeps each database as it is. A process that serves or works first
//! converts every database as it asks (`convert`); a new mailbox follows the server database.
//!
//! A connection gets its key through SQLite's own handle before its first read (`unlock`), never in
//! a statement sqlx runs: sqlx's slow-statement log prints a statement's SQL.

use std::{
    ffi::OsString,
    fmt,
    fs::{self, File},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    ptr,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use data_encoding::HEXUPPER;
use sqlx::{ConnectOptions, Connection, SqliteConnection, sqlite::SqliteConnectOptions};

use crate::{cli::Console, secrets, storage, upgrade::Progress};

const SALT: &[u8] = b"Postroom database key v1";
const HEADER: &[u8; 16] = b"SQLite format 3\0";
const MB: u64 = 1024 * 1024;

/// What `POSTROOM_ENCRYPT_DATABASES` asks for: encrypted databases (`true`), plain ones (`false`),
/// or none of either when it is unset, so forgetting it never decrypts a server.
pub(crate) fn wanted() -> Result<Option<bool>> {
    std::env::var_os("POSTROOM_ENCRYPT_DATABASES")
        .map_or(Ok(None), |value| parse(&value.to_string_lossy()))
}

fn parse(value: &str) -> Result<Option<bool>> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" => Ok(None),
        "true" | "1" | "yes" | "on" => Ok(Some(true)),
        "false" | "0" | "no" | "off" => Ok(Some(false)),
        _ => anyhow::bail!("POSTROOM_ENCRYPT_DATABASES must be true or false."),
    }
}

/// A database's SQLCipher key. Never printed, and cleared when it drops.
pub(crate) struct DatabaseKey([u8; 32]);

impl DatabaseKey {
    pub(crate) fn server(master: &[u8; 32]) -> Result<Self> {
        Ok(Self(secrets::derive(master, SALT, b"server")?))
    }

    pub(crate) fn mailbox(master: &[u8; 32], user: i64) -> Result<Self> {
        Ok(Self(secrets::derive(
            master,
            SALT,
            format!("user:{user}").as_bytes(),
        )?))
    }

    /// The key as SQLCipher takes raw key bytes, `x'…'`: used as it is, with no key derivation
    /// each time a connection opens. The caller clears it (`clear`).
    fn raw(&self) -> Vec<u8> {
        format!("x'{}'", HEXUPPER.encode(&self.0)).into_bytes()
    }
}

impl Drop for DatabaseKey {
    fn drop(&mut self) {
        clear(&mut self.0);
    }
}

impl fmt::Debug for DatabaseKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DatabaseKey(…)")
    }
}

fn clear(bytes: &mut [u8]) {
    for byte in bytes {
        // SAFETY: `byte` is a valid, aligned reference; a volatile write is not optimized away.
        unsafe { ptr::write_volatile(byte, 0) };
    }
}

/// What a database file is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum State {
    /// Missing or empty: whoever opens it first decides.
    New,
    Plain,
    Encrypted,
}

pub(crate) fn state(path: &Path) -> Result<State> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(State::New),
        Err(error) => return Err(error).context("read a database header"),
    };
    let mut header = [0_u8; 16];
    let mut read = 0;
    while read < header.len() {
        match file.read(&mut header[read..])? {
            0 => break,
            count => read += count,
        }
    }
    Ok(match read {
        0 => State::New,
        _ if &header == HEADER => State::Plain,
        _ => State::Encrypted,
    })
}

/// Gives connection `conn` its key through SQLite's own handle, before anything reads the
/// database, and checks it: a wrong key finds no database at the first read.
pub(crate) async fn unlock(conn: &mut SqliteConnection, key: &DatabaseKey) -> sqlx::Result<()> {
    {
        let mut handle = conn.lock_handle().await?;
        let db = handle.as_raw_handle().as_ptr();
        let mut statement = b"PRAGMA key = \"".to_vec();
        statement.extend(key.raw());
        statement.extend(b"\";\0");
        // SAFETY: `db` is this connection's open handle, locked for the call, and the statement
        // ends with NUL.
        let status = unsafe {
            libsqlite3_sys::sqlite3_exec(
                db,
                statement.as_ptr().cast(),
                None,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        clear(&mut statement);
        if status != libsqlite3_sys::SQLITE_OK {
            return Err(sqlx::Error::Configuration(
                "Could not set a database key.".into(),
            ));
        }
    }
    sqlx::query("SELECT count(*) FROM sqlite_schema")
        .execute(&mut *conn)
        .await
        .map_err(|_| {
            sqlx::Error::Configuration("The master key does not open this database.".into())
        })?;
    Ok(())
}

/// Opens one connection with `options`, unlocked with `key` when the database is encrypted.
pub(crate) async fn connect(
    options: &SqliteConnectOptions,
    key: Option<&DatabaseKey>,
) -> Result<SqliteConnection> {
    let mut conn = options.connect().await?;
    if let Some(key) = key {
        unlock(&mut conn, key).await?;
    }
    Ok(conn)
}

/// A database in a data directory: the server's, or a user's mailbox.
struct Database {
    path: PathBuf,
    user: Option<i64>,
}

impl Database {
    fn key(&self, master: &[u8; 32]) -> Result<DatabaseKey> {
        match self.user {
            Some(user) => DatabaseKey::mailbox(master, user),
            None => DatabaseKey::server(master),
        }
    }

    fn label(&self, encrypt: bool) -> String {
        let action = if encrypt { "Encrypting" } else { "Decrypting" };
        match self.user {
            Some(user) => format!("{action} the mailbox of user {user}"),
            None => format!("{action} the server database"),
        }
    }
}

fn databases(root: &Path) -> Result<Vec<Database>> {
    let mut found = vec![Database {
        path: root.join("server.sqlite"),
        user: None,
    }];
    let users = match fs::read_dir(root.join("users")) {
        Ok(users) => users,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(found),
        Err(error) => return Err(error.into()),
    };
    for entry in users {
        let entry = entry?;
        let Some(user) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
        else {
            continue;
        };
        let path = entry.path().join("postroom.sqlite");
        if entry.file_type()?.is_dir() && path.is_file() {
            found.push(Database {
                path,
                user: Some(user),
            });
        }
    }
    Ok(found)
}

/// Whether database `path` is not yet what `encrypt` asks for.
fn differs(path: &Path, encrypt: bool) -> Result<bool> {
    Ok(matches!(
        (state(path)?, encrypt),
        (State::Plain, true) | (State::Encrypted, false)
    ))
}

/// Makes every database in data directory `root` plain or encrypted, as `encrypt` asks, before
/// the process opens it. Nothing happens when they all are already. A conversion takes the data
/// directory to itself, so other Postroom processes must be stopped, and reports its progress.
/// With `encrypt`, a new data directory gets an encrypted server database, which new mailboxes
/// follow, and a master key when it has none.
pub(crate) async fn convert(root: &Path, encrypt: bool, console: Console) -> Result<()> {
    let server = root.join("server.sqlite");
    let fresh = encrypt && state(&server)? == State::New;
    let mut pending = Vec::new();
    for database in databases(root)? {
        if differs(&database.path, encrypt)? {
            pending.push(database);
        }
    }
    if !fresh && pending.is_empty() {
        return Ok(());
    }
    storage::private_dir(root)?;
    let _exclusive = storage::lock_exclusive(root)?;
    let master = if encrypt {
        secrets::master_key_or_new(root)?
    } else {
        secrets::existing_master_key(root)?
    };
    if fresh && state(&server)? == State::New {
        let key = DatabaseKey::server(&master)?;
        let options = SqliteConnectOptions::new()
            .filename(&server)
            .create_if_missing(true);
        let mut db = connect(&options, Some(&key)).await?;
        sqlx::query("PRAGMA journal_mode = WAL")
            .execute(&mut db)
            .await?;
        db.close().await?;
    }
    for database in pending {
        // Another process may have converted it before this one took the directory.
        if differs(&database.path, encrypt)? {
            convert_one(&database, &master, encrypt, console)
                .await
                .with_context(|| database.label(encrypt).to_lowercase())?;
        }
    }
    Ok(())
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(suffix);
    PathBuf::from(name)
}

fn remove_if_present(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Copies `database` into a plain or encrypted twin with `sqlcipher_export`, which copies the
/// tables, virtual tables (full-text and vector search included), triggers and schema version,
/// checks the twin, and puts it in the database's place.
async fn convert_one(
    database: &Database,
    master: &[u8; 32],
    encrypt: bool,
    console: Console,
) -> Result<()> {
    let key = database.key(master)?;
    let target = sibling(&database.path, ".converting");
    for leftover in [&target, &sibling(&target, "-journal")] {
        remove_if_present(leftover)?;
    }
    // ATTACH makes the twin's file only on a connection that may create files. The export and the
    // check read the whole database, so they are slow by design, and the progress tells.
    let options = SqliteConnectOptions::new()
        .filename(&database.path)
        .create_if_missing(true)
        .disable_statement_logging();
    let mut source = connect(&options, (!encrypt).then_some(&key)).await?;
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(&mut source)
        .await?;
    // SQLCipher answers some pragmas as text.
    let (pages, free, page_size): (u64, u64, u64) = sqlx::query_as(
        "SELECT CAST((SELECT page_count FROM pragma_page_count()) AS INTEGER),
                CAST((SELECT freelist_count FROM pragma_freelist_count()) AS INTEGER),
                CAST((SELECT page_size FROM pragma_page_size()) AS INTEGER)",
    )
    .fetch_one(&mut source)
    .await?;
    let tables: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_schema")
        .fetch_one(&mut source)
        .await?;
    let mut progress = Progress::new(console, database.label(encrypt)).unit(" MB");
    progress.total((pages - free) * page_size / MB);
    // A bound value: the statement's SQL, which a log may print, holds no key. An empty key
    // attaches a plain database.
    let twin_key = if encrypt {
        String::from_utf8(key.raw())?
    } else {
        String::new()
    };
    sqlx::query("ATTACH DATABASE ? AS converted KEY ?")
        .bind(target.to_string_lossy().into_owned())
        .bind(twin_key)
        .execute(&mut source)
        .await?;
    {
        let export = sqlx::query("SELECT sqlcipher_export('converted')").execute(&mut source);
        tokio::pin!(export);
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                result = &mut export => {
                    result?;
                    break;
                }
                _ = tick.tick() => {
                    let written = fs::metadata(&target).map_or(0, |meta| meta.len());
                    progress.set(written / MB);
                }
            }
        }
    }
    sqlx::query("DETACH DATABASE converted")
        .execute(&mut source)
        .await?;
    source.close().await?;

    // The twin must open with its key, pass SQLite's check and hold the same schema.
    console.info(
        "upgrade",
        format_args!("{} · checking the copy", database.label(encrypt)),
    );
    let twin = SqliteConnectOptions::new()
        .filename(&target)
        .read_only(true)
        .disable_statement_logging();
    let mut twin = connect(&twin, encrypt.then_some(&key)).await?;
    let check: String = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_one(&mut twin)
        .await?;
    ensure!(
        check == "ok",
        "The converted database failed SQLite's check."
    );
    let copied: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_schema")
        .fetch_one(&mut twin)
        .await?;
    ensure!(copied == tables, "The converted database lacks tables.");
    twin.close().await?;

    File::open(&target)?.sync_all()?;
    for companion in ["-wal", "-shm"] {
        remove_if_present(&sibling(&database.path, companion))?;
    }
    fs::rename(&target, &database.path)?;
    if let Some(directory) = database.path.parent() {
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
    }
    progress.finish();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cli::Colors, storage::Store};

    fn console() -> Console {
        Console::new(Colors::Never)
    }

    async fn close(store: Store) -> Result<()> {
        store.server.close().await;
        drop(store);
        Ok(())
    }

    /// What a mailbox holds, read back through its search indexes.
    async fn found(store: &Store, user: i64) -> Result<(Vec<i64>, Vec<i64>)> {
        let db = &store.mailbox(user).await?.db;
        let words = sqlx::query_scalar(
            "SELECT rowid FROM message_search WHERE message_search MATCH 'harbour'",
        )
        .fetch_all(db)
        .await?;
        let nearest = sqlx::query_scalar(
            "SELECT rowid FROM probe_bits WHERE bits MATCH vec_bit(X'F000') AND k = 1",
        )
        .fetch_all(db)
        .await?;
        db.close().await;
        Ok((words, nearest))
    }

    #[test]
    fn the_setting_reads_true_false_or_nothing() {
        assert_eq!(parse("true").unwrap(), Some(true));
        assert_eq!(parse(" ON ").unwrap(), Some(true));
        assert_eq!(parse("0").unwrap(), Some(false));
        assert_eq!(parse("").unwrap(), None);
        assert!(parse("maybe").is_err());
    }

    #[tokio::test]
    async fn databases_convert_both_ways_and_keep_their_search_indexes() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        let store = Store::open(root.to_owned()).await?;
        let alice = store.provision("alice").await?;
        {
            let db = &store.mailbox(alice).await?.db;
            sqlx::raw_sql(
                "INSERT INTO message_search(rowid, subject, sender, recipients, text)
                     VALUES (7, 'Harbour schedule', 'sender@example.test', '', 'ferry times'),
                            (8, 'Lunch', 'other@example.test', '', 'sandwiches');
                 CREATE VIRTUAL TABLE probe_bits USING vec0(bits bit[16]);
                 INSERT INTO probe_bits(rowid, bits) VALUES (1, vec_bit(X'0F00'));
                 INSERT INTO probe_bits(rowid, bits) VALUES (2, vec_bit(X'F000'));",
            )
            .execute(db)
            .await?;
            db.close().await;
        }
        let expected = found(&store, alice).await?;
        assert_eq!(expected, (vec![7], vec![2]));
        let mailbox = root
            .join("users")
            .join(alice.to_string())
            .join("postroom.sqlite");
        assert_eq!(state(&mailbox)?, State::Plain);
        close(store).await?;

        // A process holding the store keeps the databases as they are.
        let open = Store::open(root.to_owned()).await?;
        assert!(convert(root, true, console()).await.is_err());
        close(open).await?;

        convert(root, true, console()).await?;
        assert_eq!(state(&root.join("server.sqlite"))?, State::Encrypted);
        assert_eq!(state(&mailbox)?, State::Encrypted);
        assert!(root.join("master.key").is_file());
        let store = Store::open(root.to_owned()).await?;
        assert_eq!(found(&store, alice).await?, expected);
        // A new mailbox follows the encrypted server database.
        let bob = store.provision("bob").await?;
        store.mailbox(bob).await?.db.close().await;
        let bobs = root
            .join("users")
            .join(bob.to_string())
            .join("postroom.sqlite");
        assert_eq!(state(&bobs)?, State::Encrypted);
        close(store).await?;
        // Converting again changes nothing.
        convert(root, true, console()).await?;

        convert(root, false, console()).await?;
        assert_eq!(state(&root.join("server.sqlite"))?, State::Plain);
        assert_eq!(state(&mailbox)?, State::Plain);
        assert_eq!(state(&bobs)?, State::Plain);
        let store = Store::open(root.to_owned()).await?;
        assert_eq!(found(&store, alice).await?, expected);
        close(store).await?;
        Ok(())
    }

    #[tokio::test]
    async fn a_new_encrypted_directory_needs_its_own_master_key() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        convert(root, true, console()).await?;
        assert_eq!(state(&root.join("server.sqlite"))?, State::Encrypted);
        let store = Store::open(root.to_owned()).await?;
        let alice = store.provision("alice").await?;
        store.mailbox(alice).await?.db.close().await;
        close(store).await?;
        let header = fs::read(root.join("server.sqlite"))?;
        assert!(!header.starts_with(HEADER));
        // Another master key opens nothing.
        fs::write(root.join("master.key"), [7_u8; 32])?;
        let refused = Store::open(root.to_owned())
            .await
            .err()
            .map(|e| format!("{e:#}"));
        assert!(refused.is_some_and(|e| e.contains("master key does not open")));
        Ok(())
    }
}
