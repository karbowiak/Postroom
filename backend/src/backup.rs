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

use crate::{secrets::KEY_FILE, storage};

const SERVER: &str = "server.sqlite";
const MAILBOX: &str = "postroom.sqlite";
const MANIFEST: &str = "manifest.json";
const FORMAT: u32 = 1;
const KEY_SIZE: u64 = 32;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    files: Vec<Entry>,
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

    let has_key = metadata(&source.join(KEY_FILE))?.is_some();
    if has_key {
        copy_file(&source.join(KEY_FILE), &staged.join(KEY_FILE))?;
        files.push(key_entry(staged)?);
    }

    snapshot(&source, staged, SERVER).await?;
    let users = inspect_server(staged, has_key).await?;
    files.push(entry(staged, SERVER)?);
    let mut count = 0;
    if optional_directory(&source.join("users"))? {
        for id in users {
            let directory = source.join("users").join(id.to_string());
            if optional_directory(&directory)? && metadata(&directory.join(MAILBOX))?.is_some() {
                let path = mailbox_path(id);
                snapshot(&source, staged, &path).await?;
                inspect_mailbox(staged, &path, has_key).await?;
                files.push(entry(staged, &path)?);
                count += 1;
            }
        }
    }

    let manifest = Manifest {
        version: FORMAT,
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

pub(crate) async fn restore(source: &Path, destination: &Path) -> Result<usize> {
    let source = source_directory(source)?;
    let destination = new_destination(&source, destination)?;
    let manifest: Manifest =
        serde_json::from_reader(BufReader::new(open_regular(&source.join(MANIFEST))?))
            .map_err(|_| anyhow::anyhow!("The backup manifest is invalid."))?;
    manifest.validate_tree(&source)?;
    let stage = stage_at(&destination)?;
    for expected in &manifest.files {
        copy_file(
            &source.join(&expected.path),
            &stage.path().join(&expected.path),
        )?;
        let actual = entry(stage.path(), &expected.path)?;
        ensure!(
            actual.size == expected.size && actual.sha256 == expected.sha256,
            "A backup file did not match its manifest checksum."
        );
    }
    let has_key = manifest.files.iter().any(|file| file.path == KEY_FILE);
    if has_key {
        key_entry(stage.path())?;
    }
    let users = inspect_server(stage.path(), has_key).await?;
    let mut count = 0;
    for file in &manifest.files {
        if let Some(id) = mailbox_id(&file.path) {
            ensure!(
                users.binary_search(&id).is_ok(),
                "The backup contains an unknown user database."
            );
            inspect_mailbox(stage.path(), &file.path, has_key).await?;
            count += 1;
        }
    }
    publish(stage, &destination)?;
    Ok(count)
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

async fn snapshot(source: &Path, destination: &Path, name: &str) -> Result<()> {
    copy_file(&source.join(name), &destination.join(name))?;
    for suffix in ["-wal", "-journal"] {
        let companion = format!("{name}{suffix}");
        if metadata(&source.join(&companion))?.is_some() {
            copy_file(&source.join(&companion), &destination.join(&companion))?;
        }
    }

    // Recover the copied journal in staging. The source database stays untouched.
    let mut db = options(&destination.join(name))
        .connect()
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
        ensure!(self.version == FORMAT, "Unsupported backup format.");
        let mut expected = HashMap::from([(PathBuf::from(MANIFEST), false)]);
        for file in &self.files {
            if let Some(id) = mailbox_id(&file.path) {
                expected.insert("users".into(), true);
                expected.insert(Path::new("users").join(id.to_string()), true);
            } else {
                ensure!(
                    matches!(file.path.as_str(), SERVER | KEY_FILE),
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

async fn checked_db(root: &Path, name: &str, required: &[&str]) -> Result<SqliteConnection> {
    let path = root.join(name);
    let mut header = [0; 20];
    open_regular(&path)?
        .read_exact(&mut header)
        .context("Read the SQLite database header")?;
    ensure!(
        &header[..16] == b"SQLite format 3\0" && header[18..] == [1, 1],
        "Invalid or uncheckpointed SQLite database in the backup."
    );
    let mut db = options(&path)
        .read_only(true)
        .immutable(true)
        .connect()
        .await
        .map_err(|_| anyhow::anyhow!("Could not validate a backup database."))?;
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
    has_key: bool,
    query: &'static str,
) -> Result<()> {
    if !has_key {
        let encrypted: bool = sqlx::query_scalar(query).fetch_one(db).await?;
        ensure!(
            !encrypted,
            "Encrypted data requires the Postroom master key."
        );
    }
    Ok(())
}

async fn inspect_server(root: &Path, has_key: bool) -> Result<Vec<i64>> {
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
    )
    .await?;
    check_key_needed(
        &mut db,
        has_key,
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

async fn inspect_mailbox(root: &Path, path: &str, has_key: bool) -> Result<()> {
    let mut db = checked_db(
        root,
        path,
        &["accounts", "configuration", "_sqlx_migrations"],
    )
    .await?;
    check_key_needed(
        &mut db,
        has_key,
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
