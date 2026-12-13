use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use data_encoding::HEXLOWER;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{ConnectOptions, Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use tempfile::{Builder, TempDir};

use crate::{
    cli::Console,
    encryption::{self, DatabaseKey, State},
    secrets::{self, KEY_FILE},
    storage,
};

mod archive;
mod online;
mod routes;
mod s3;
mod scheduled;
mod settings;

pub(crate) use routes::routes;
pub(crate) use scheduled::{enqueue_due, register_worker};

const SERVER: &str = "server.sqlite";
const MAILBOX: &str = "postroom.sqlite";
const MANIFEST: &str = "manifest.json";
/// Format 2 leaves the master key out and names it (`key`); format 1 held it as one of its files.
const FORMAT: u32 = 2;
/// The archive of a backup: a tar stream of a format 2 tree, age-encrypted or not.
const ARCHIVE_FORMAT: u32 = 1;
const KEY_SIZE: u64 = 32;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    /// Which master key the backup's data needs (`secrets::key_id`): a restore is given it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
    /// How the backup was archived, when it was: a backup directory has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive: Option<ArchiveInfo>,
    files: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ArchiveInfo {
    version: u32,
    /// When the backup was made, in UTC (RFC 3339).
    created: String,
    /// Whether the archive is encrypted with age.
    encrypted: bool,
    /// The age public keys that it is encrypted to, which name the identities that open it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recipients: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    size: u64,
    sha256: String,
}

pub(crate) async fn create(source: &Path, destination: &Path) -> Result<usize> {
    let source = source_directory(source)?;
    let destination = new_destination(&source, destination)?;
    ensure!(
        metadata(&source.join(MANIFEST))?.is_none(),
        "Choose a Postroom data directory as the backup source."
    );
    ensure!(
        metadata(&source.join(SERVER))?.is_some_and(|meta| meta.is_file()),
        "The source has no regular Postroom server database."
    );
    let _offline = storage::lock_offline(&source)?;
    let stage = stage_at(&destination)?;
    let staged = stage.path();
    let mut files = Vec::new();

    // The key stays out of the backup, which only names it: whoever holds the backup also needs
    // the key, kept apart, to read its encrypted databases and stored credentials.
    let master = metadata(&secrets::key_path(&source))?
        .map(|_| secrets::existing_master_key(&source))
        .transpose()?;
    let master = master.as_ref();

    snapshot(&source, staged, SERVER, master).await?;
    let users = inspect_server(staged, master).await?;
    files.push(entry(staged, SERVER)?);
    let mut count = 0;
    if optional_directory(&source.join("users"))? {
        for id in users {
            let directory = source.join("users").join(id.to_string());
            if optional_directory(&directory)? && metadata(&directory.join(MAILBOX))?.is_some() {
                let path = mailbox_path(id);
                snapshot(&source, staged, &path, master).await?;
                inspect_mailbox(staged, &path, master).await?;
                files.push(entry(staged, &path)?);
                count += 1;
            }
        }
    }

    let manifest = Manifest {
        version: FORMAT,
        key: master.map(secrets::key_id),
        archive: None,
        files,
    };
    let mut file = private_file(&staged.join(MANIFEST))?;
    serde_json::to_writer_pretty(&mut file, &manifest)?;
    file.write_all(b"\n")?;
    drop(file);
    manifest.validate_tree(staged)?;
    publish(stage, &destination)?;
    Ok(count)
}

/// Restores backup `source` into a new data directory `destination`. The backup is a directory
/// (`database:backup`), or an archive file: `.tar`, or `.tar.age` opened with the age identity
/// file `identity`. An archive unpacks into private staging and is checked there like a directory.
/// A backup that names a master key needs it: `key_file`, else `POSTROOM_MASTER_KEY_FILE`. A key
/// given as `key_file` goes into the new data directory, unless `POSTROOM_MASTER_KEY_FILE` keeps it
/// elsewhere: then that file must hold the same key.
pub(crate) async fn restore(
    source: &Path,
    destination: &Path,
    key_file: Option<&Path>,
    identity: Option<&Path>,
) -> Result<usize> {
    let source = source.canonicalize().context("Open the backup")?;
    let destination = new_destination(&source, destination)?;
    let stage = stage_at(&destination)?;
    let manifest = if source.is_dir() {
        let manifest = read_manifest(&source)?;
        manifest.validate_tree(&source)?;
        for expected in &manifest.files {
            copy_file(
                &source.join(&expected.path),
                &stage.path().join(&expected.path),
            )?;
        }
        manifest
    } else {
        ensure!(
            source.is_file(),
            "The backup must be a directory or an archive file."
        );
        archive::unpack(&source, identity, stage.path())?;
        let manifest = read_manifest(stage.path())?;
        manifest.validate_tree(stage.path())?;
        fs::remove_file(stage.path().join(MANIFEST))?;
        manifest
    };
    for expected in &manifest.files {
        let actual = entry(stage.path(), &expected.path)?;
        ensure!(
            actual.size == expected.size && actual.sha256 == expected.sha256,
            "A backup file did not match its manifest checksum."
        );
    }
    let master = match &manifest.key {
        // Format 1 held the key.
        None if manifest.files.iter().any(|file| file.path == KEY_FILE) => {
            key_entry(stage.path())?;
            Some(secrets::master_key_from(&stage.path().join(KEY_FILE))?)
        }
        None => None,
        Some(id) => Some(given_key(stage.path(), id, key_file)?),
    };
    let master = master.as_ref();
    let users = inspect_server(stage.path(), master).await?;
    let mut count = 0;
    for file in &manifest.files {
        if let Some(id) = mailbox_id(&file.path) {
            ensure!(
                users.binary_search(&id).is_ok(),
                "The backup contains an unknown user database."
            );
            inspect_mailbox(stage.path(), &file.path, master).await?;
            count += 1;
        }
    }
    publish(stage, &destination)?;
    Ok(count)
}

/// The master key a restore was given, which must be backup key `id`, put where the restored
/// server reads it (`restore`).
fn given_key(stage: &Path, id: &str, key_file: Option<&Path>) -> Result<[u8; 32]> {
    let configured = std::env::var_os("POSTROOM_MASTER_KEY_FILE")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let path = key_file.or(configured.as_deref()).with_context(|| {
        format!("The backup needs its master key ({id}). Give it with --master-key.")
    })?;
    let master = secrets::master_key_from(path)?;
    ensure!(
        secrets::key_id(&master) == id,
        "This master key is not the backup's ({id})."
    );
    match (key_file, &configured) {
        (Some(file), None) => {
            copy_file(file, &stage.join(KEY_FILE))?;
            key_entry(stage)?;
        }
        (Some(_), Some(configured)) => ensure!(
            secrets::master_key_from(configured)? == master,
            "POSTROOM_MASTER_KEY_FILE holds another key than --master-key."
        ),
        (None, _) => {}
    }
    Ok(master)
}

fn read_manifest(root: &Path) -> Result<Manifest> {
    serde_json::from_reader(BufReader::new(open_regular(&root.join(MANIFEST))?))
        .map_err(|_| anyhow::anyhow!("The backup manifest is invalid."))
}

/// The UTC time in an archive's name, `postroom-20261213T020000Z.tar` or `….tar.age`: `None` for
/// any other name, which pruning leaves alone.
fn archive_time(name: &str) -> Option<&str> {
    let time = name
        .strip_prefix("postroom-")?
        .strip_suffix(".tar.age")
        .or_else(|| name.strip_prefix("postroom-")?.strip_suffix(".tar"))?;
    let bytes = time.as_bytes();
    (bytes.len() == 16
        && bytes[8] == b'T'
        && bytes[15] == b'Z'
        && bytes[..8]
            .iter()
            .chain(&bytes[9..15])
            .all(u8::is_ascii_digit))
    .then_some(time)
}

/// Checks the backup settings before a process that serves, works or schedules starts, and says
/// where backups go. Without age recipients, warns once that archives are readable by whoever
/// gets them.
pub(crate) fn announce(root: &Path, console: Console) -> Result<()> {
    let settings = settings::Settings::from_env(root)?;
    if !settings.configured() {
        return Ok(());
    }
    let mut destinations = Vec::new();
    if let Some(dir) = &settings.local {
        destinations.push(dir.display().to_string());
    }
    if let Some(s3) = &settings.s3 {
        destinations.push(s3.location());
    }
    console.info(
        "backup",
        format_args!(
            "To {} · every {} h · keeping {}",
            destinations.join(" and "),
            settings.interval_hours,
            settings.keep
        ),
    );
    if settings.recipients.is_empty() {
        tracing::warn!(
            "Backups are not encrypted: whoever gets an archive can read it. Set \
             POSTROOM_BACKUP_AGE_RECIPIENT to encrypt them. Encrypted databases stay encrypted \
             inside an archive."
        );
    }
    Ok(())
}

/// `database:backup --to-configured`: backs up the data directory `root`, served or not, to the
/// configured destinations now, and records the run as the scheduled ones are.
pub(crate) async fn run_configured(root: &Path, console: Console) -> Result<()> {
    announce(root, console)?;
    let store = storage::Store::open(root.to_path_buf()).await?;
    let cancel = tokio_util::sync::CancellationToken::new();
    let stop = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            stop.cancel();
        }
    });
    match scheduled::run(&store, scheduled::Trigger::Command, &cancel).await? {
        scheduled::Ran::Off => anyhow::bail!(
            "No backup destination is set: set POSTROOM_BACKUP_DIR or POSTROOM_BACKUP_S3_URL."
        ),
        scheduled::Ran::Busy => anyhow::bail!("Another backup runs now. Try again after it."),
        scheduled::Ran::Done(run) => match (run.outcome, run.failure) {
            (Some(scheduled::Outcome::Succeeded), _) => {
                console.success(
                    "backup",
                    format_args!(
                        "Saved {} · {} bytes",
                        run.archive.unwrap_or_default(),
                        run.size.unwrap_or_default()
                    ),
                );
                Ok(())
            }
            (_, failure) => anyhow::bail!(
                "The backup failed: {}",
                failure.unwrap_or_else(|| "unknown error".into())
            ),
        },
    }
}

fn source_directory(path: &Path) -> Result<PathBuf> {
    let path = path.canonicalize().context("Open the source directory")?;
    ensure!(path.is_dir(), "The source must be a directory.");
    Ok(path)
}

fn new_destination(source: &Path, path: &Path) -> Result<PathBuf> {
    let name = path
        .file_name()
        .context("Choose a new destination directory.")?;
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = parent
        .canonicalize()
        .context("Open the destination's existing parent directory")?;
    ensure!(
        parent.is_dir(),
        "The destination parent must be a directory."
    );
    let destination = parent.join(name);
    ensure!(
        !destination.starts_with(source) && !source.starts_with(&destination),
        "Choose a destination outside the source directory."
    );
    ensure!(
        metadata(&destination)?.is_none(),
        "The destination already exists."
    );
    Ok(destination)
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn optional_directory(path: &Path) -> Result<bool> {
    let Some(meta) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(
        meta.is_dir(),
        "The source contains an invalid user database directory."
    );
    Ok(true)
}

fn stage_at(destination: &Path) -> Result<TempDir> {
    let mut builder = Builder::new();
    builder.prefix(".postroom-stage-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    Ok(builder.tempdir_in(destination.parent().unwrap())?)
}

fn open_regular(path: &Path) -> Result<File> {
    #[cfg(unix)]
    let file: File = {
        use rustix::fs::{Mode, OFlags, open};
        open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .context("Open a regular backup file")?
        .into()
    };
    #[cfg(not(unix))]
    let file = {
        ensure!(
            fs::symlink_metadata(path)?.is_file(),
            "Expected a regular backup file."
        );
        File::open(path)?
    };
    ensure!(
        file.metadata()?.is_file(),
        "Expected a regular backup file."
    );
    Ok(file)
}

fn private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn copy_file(source: &Path, destination: &Path) -> Result<()> {
    storage::private_dir(destination.parent().unwrap())?;
    io::copy(&mut open_regular(source)?, &mut private_file(destination)?)
        .context("Copy a Postroom data file")?;
    Ok(())
}

async fn snapshot(
    source: &Path,
    destination: &Path,
    name: &str,
    master: Option<&[u8; 32]>,
) -> Result<()> {
    copy_file(&source.join(name), &destination.join(name))?;
    for suffix in ["-wal", "-journal"] {
        let companion = format!("{name}{suffix}");
        if metadata(&source.join(&companion))?.is_some() {
            copy_file(&source.join(&companion), &destination.join(&companion))?;
        }
    }
    // Recover the copied journal in staging. The source database stays untouched.
    consolidate(destination, name, master).await
}

/// Puts the staged copy `name` under `destination` in DELETE journal mode, which a restore checks:
/// a journal or WAL beside it is folded in, and none is left.
async fn consolidate(destination: &Path, name: &str, master: Option<&[u8; 32]>) -> Result<()> {
    let key = database_key(destination, name, master)?;
    let mut db = encryption::connect(&options(&destination.join(name)), key.as_ref())
        .await
        .map_err(|_| anyhow::anyhow!("Could not open a staged SQLite database."))?;
    let journal: String = sqlx::query_scalar("PRAGMA journal_mode=DELETE")
        .fetch_one(&mut db)
        .await
        .map_err(|_| anyhow::anyhow!("Could not consolidate a staged SQLite journal."))?;
    ensure!(
        journal == "delete",
        "Could not consolidate a staged SQLite journal."
    );
    db.close().await?;
    Ok(())
}

/// The key of database `name` under `root` when it is encrypted, from master key `master`.
fn database_key(root: &Path, name: &str, master: Option<&[u8; 32]>) -> Result<Option<DatabaseKey>> {
    if encryption::state(&root.join(name))? != State::Encrypted {
        return Ok(None);
    }
    let master = master.context("An encrypted database needs the Postroom master key.")?;
    Ok(Some(match mailbox_id(name) {
        Some(user) => DatabaseKey::mailbox(master, user)?,
        None => DatabaseKey::server(master)?,
    }))
}

fn mailbox_path(id: i64) -> String {
    format!("users/{id}/{MAILBOX}")
}

fn mailbox_id(path: &str) -> Option<i64> {
    let id: i64 = path
        .strip_prefix("users/")?
        .strip_suffix("/postroom.sqlite")?
        .parse()
        .ok()?;
    (id > 0 && mailbox_path(id) == path).then_some(id)
}

fn entry(root: &Path, path: &str) -> Result<Entry> {
    let mut file = open_regular(&root.join(path))?;
    let mut size = 0;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        size += u64::try_from(read)?;
        hash.update(&buffer[..read]);
    }
    Ok(Entry {
        path: path.into(),
        size,
        sha256: HEXLOWER.encode(&hash.finalize()),
    })
}

fn key_entry(root: &Path) -> Result<Entry> {
    let entry = entry(root, KEY_FILE)?;
    ensure!(
        entry.size == KEY_SIZE,
        "The Postroom master key has an invalid length."
    );
    Ok(entry)
}

impl Manifest {
    fn validate_tree(&self, root: &Path) -> Result<()> {
        ensure!(
            self.version == FORMAT || (self.version == 1 && self.key.is_none()),
            "Unsupported backup format."
        );
        ensure!(
            self.archive
                .as_ref()
                .is_none_or(|archive| archive.version == ARCHIVE_FORMAT && self.version == FORMAT),
            "Unsupported backup format."
        );
        let mut expected = HashMap::from([(PathBuf::from(MANIFEST), false)]);
        for file in &self.files {
            if let Some(id) = mailbox_id(&file.path) {
                expected.insert("users".into(), true);
                expected.insert(Path::new("users").join(id.to_string()), true);
            } else {
                ensure!(
                    file.path == SERVER || (file.path == KEY_FILE && self.version == 1),
                    "Invalid path in backup manifest."
                );
            }
            ensure!(
                file.sha256.len() == 64 && HEXLOWER.decode(file.sha256.as_bytes()).is_ok(),
                "Invalid checksum in backup manifest."
            );
            ensure!(
                expected.insert(PathBuf::from(&file.path), false).is_none(),
                "Duplicate path in backup manifest."
            );
        }
        ensure!(
            expected.contains_key(Path::new(SERVER)),
            "The backup lacks a server database."
        );
        check_tree(root, Path::new(""), &mut expected)?;
        ensure!(
            expected.is_empty(),
            "A file or directory listed in the backup is missing."
        );
        Ok(())
    }
}

fn check_tree(root: &Path, relative: &Path, expected: &mut HashMap<PathBuf, bool>) -> Result<()> {
    for entry in fs::read_dir(root.join(relative))? {
        let entry = entry?;
        let path = relative.join(entry.file_name());
        let file_type = entry.file_type()?;
        match expected.remove(&path) {
            Some(true) if file_type.is_dir() => check_tree(root, &path, expected)?,
            Some(false) if file_type.is_file() => {}
            _ => anyhow::bail!("The backup contains an unexpected file or directory."),
        }
    }
    Ok(())
}

fn options(path: &Path) -> SqliteConnectOptions {
    // A mailbox's vector index is a vec0 table, which only sqlite-vec reads.
    crate::storage::register_extensions();
    SqliteConnectOptions::new()
        .filename(path)
        .busy_timeout(Duration::ZERO)
        .pragma("trusted_schema", "OFF")
        .disable_statement_logging()
}

async fn checked_db(
    root: &Path,
    name: &str,
    required: &[&str],
    master: Option<&[u8; 32]>,
) -> Result<SqliteConnection> {
    let path = root.join(name);
    let mut header = [0; 20];
    open_regular(&path)?
        .read_exact(&mut header)
        .context("Read the SQLite database header")?;
    // An encrypted database's header is encrypted too: its journal mode is read once it opens.
    let key = database_key(root, name, master)?;
    ensure!(
        key.is_some() || (&header[..16] == b"SQLite format 3\0" && header[18..] == [1, 1]),
        "Invalid or uncheckpointed SQLite database in the backup."
    );
    let mut db = encryption::connect(
        &options(&path).read_only(true).immutable(true),
        key.as_ref(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("Could not validate a backup database."))?;
    if key.is_some() {
        let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&mut db)
            .await?;
        ensure!(
            journal == "delete",
            "Invalid or uncheckpointed SQLite database in the backup."
        );
    }
    let check: String = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_one(&mut db)
        .await
        .map_err(|_| anyhow::anyhow!("Could not validate a backup database."))?;
    ensure!(
        check == "ok",
        "A backup database failed SQLite's integrity check."
    );
    for table in required {
        ensure!(
            has_table(&mut db, table).await?,
            "A backup database lacks required Postroom tables."
        );
    }
    Ok(db)
}

async fn has_table(db: &mut SqliteConnection, table: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)",
    )
    .bind(table)
    .fetch_one(db)
    .await?)
}

async fn check_key_needed(
    db: &mut SqliteConnection,
    master: Option<&[u8; 32]>,
    query: &'static str,
) -> Result<()> {
    if master.is_none() {
        let encrypted: bool = sqlx::query_scalar(query).fetch_one(db).await?;
        ensure!(
            !encrypted,
            "Encrypted data requires the Postroom master key."
        );
    }
    Ok(())
}

async fn inspect_server(root: &Path, master: Option<&[u8; 32]>) -> Result<Vec<i64>> {
    let mut db = checked_db(
        root,
        SERVER,
        &[
            "users",
            "server_settings",
            "sessions",
            "river_job",
            "_sqlx_migrations",
        ],
        master,
    )
    .await?;
    check_key_needed(
        &mut db,
        master,
        "SELECT EXISTS(SELECT 1 FROM users WHERE totp_secret IS NOT NULL)
             OR EXISTS(SELECT 1 FROM server_settings WHERE vapid_private_key IS NOT NULL)
             OR EXISTS(SELECT 1 FROM push_devices)",
    )
    .await?;
    let users: Vec<i64> = sqlx::query_scalar("SELECT id FROM users ORDER BY id")
        .fetch_all(&mut db)
        .await?;
    ensure!(
        users.iter().all(|id| *id > 0),
        "Invalid user ID in the server database."
    );
    db.close().await?;
    Ok(users)
}

async fn inspect_mailbox(root: &Path, path: &str, master: Option<&[u8; 32]>) -> Result<()> {
    let mut db = checked_db(
        root,
        path,
        &["accounts", "configuration", "_sqlx_migrations"],
        master,
    )
    .await?;
    check_key_needed(
        &mut db,
        master,
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE secret IS NOT NULL OR smtp_secret IS NOT NULL)
             OR EXISTS(SELECT 1 FROM configuration WHERE key='ai.provider.key' AND json_type(value)='text')",
    )
    .await?;
    db.close().await?;
    Ok(())
}

fn sync_tree(path: &Path) -> Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            sync_tree(&entry.path())?;
        } else {
            open_regular(&entry.path())?.sync_all()?;
        }
    }
    sync_directory(path)
}

fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn publish(stage: TempDir, destination: &Path) -> Result<()> {
    sync_tree(stage.path()).context("Sync the staged directory")?;
    rename_new(stage.path(), destination).context("Publish the new directory")?;
    let _ = stage.keep();
    sync_directory(destination.parent().unwrap())
        .context("Sync the destination parent directory")?;
    Ok(())
}

#[cfg(any(
    target_vendor = "apple",
    target_os = "linux",
    target_os = "android",
    target_os = "redox"
))]
fn rename_new(source: &Path, destination: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    Ok(renameat_with(
        CWD,
        source,
        CWD,
        destination,
        RenameFlags::NOREPLACE,
    )?)
}

#[cfg(windows)]
fn rename_new(source: &Path, destination: &Path) -> io::Result<()> {
    // Windows directory renames fail if the destination already exists.
    fs::rename(source, destination)
}

#[cfg(not(any(
    windows,
    target_vendor = "apple",
    target_os = "linux",
    target_os = "android",
    target_os = "redox"
)))]
fn rename_new(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Atomic directory publication is unavailable on this platform.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_staging_and_an_existing_destination_leave_no_public_copy() -> Result<()> {
        let parent = tempfile::tempdir()?;
        let destination = parent.path().join("backup");
        let stage = stage_at(&destination)?;
        private_file(&stage.path().join(SERVER))?;
        drop(stage);
        assert_eq!(fs::read_dir(parent.path())?.count(), 0);

        let stage = stage_at(&destination)?;
        private_file(&stage.path().join(SERVER))?;
        fs::create_dir(&destination)?;
        assert!(publish(stage, &destination).is_err());
        assert_eq!(fs::read_dir(&destination)?.count(), 0);
        assert_eq!(fs::read_dir(parent.path())?.count(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn encrypted_backups_leave_the_key_out_and_restore_with_it() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let source = scratch.path().join("data");
        let store = storage::Store::open(source.clone()).await?;
        let alice = store.provision("alice").await?;
        store.mailbox(alice).await?.db.close().await;
        store.server.close().await;
        drop(store);
        let console = crate::cli::Console::new(crate::cli::Colors::Never);
        encryption::convert(&source, true, console).await?;

        let backup = scratch.path().join("backup");
        assert_eq!(create(&source, &backup).await?, 1);
        assert!(!backup.join(KEY_FILE).exists());
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(backup.join(MANIFEST))?)?;
        assert_eq!(manifest["version"], 2);
        let id = secrets::key_id(&secrets::existing_master_key(&source)?);
        assert_eq!(manifest["key"], id.as_str());
        assert_eq!(encryption::state(&backup.join(SERVER))?, State::Encrypted);

        // Without the key, or with another, nothing is restored.
        let none = scratch.path().join("none");
        let refused = restore(&backup, &none, None, None)
            .await
            .err()
            .map(|e| e.to_string());
        assert!(refused.is_some_and(|e| e.contains(&id)));
        let other = scratch.path().join("other.key");
        fs::write(&other, [9_u8; 32])?;
        let wrong = scratch.path().join("wrong");
        assert!(restore(&backup, &wrong, Some(&other), None).await.is_err());
        assert!(!none.exists() && !wrong.exists());

        let restored = scratch.path().join("restored");
        let key = source.join(KEY_FILE);
        assert_eq!(restore(&backup, &restored, Some(&key), None).await?, 1);
        assert_eq!(fs::read(restored.join(KEY_FILE))?, fs::read(&key)?);
        let store = storage::Store::open(restored.clone()).await?;
        assert_eq!(encryption::state(&restored.join(SERVER))?, State::Encrypted);
        let users: i64 = sqlx::query_scalar("SELECT count(*) FROM users")
            .fetch_one(&store.server)
            .await?;
        assert_eq!(users, 1);
        store.mailbox(alice).await?;
        Ok(())
    }

    #[tokio::test]
    async fn database_pools_keep_the_data_directory_lease() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        let store = storage::Store::open(root.to_owned()).await?;
        store.provision("alice").await?;
        let user = store.mailbox(1).await?.db.clone();
        let server = store.server.clone();
        drop(store);
        assert!(storage::lock_offline(root).is_err());
        server.close().await;
        drop(server);
        assert!(storage::lock_offline(root).is_err());
        user.close().await;
        drop(user);
        let offline = storage::lock_offline(root)?;
        assert!(storage::Store::open(root.to_owned()).await.is_err());
        drop(offline);
        storage::Store::open(root.to_owned()).await?;
        Ok(())
    }
}
