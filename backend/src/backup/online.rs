//! Backups of a running server. Each database is copied with `VACUUM INTO` on a connection of its
//! own, inside one read transaction: the copy is consistent in itself while the server goes on
//! reading and writing, and WAL mode lets writers continue. SQLCipher attaches the copy with the key
//! of the database it copies, so an encrypted database's copy is encrypted with the same key. The
//! copy holds every table, full-text and vector index included: their data is in ordinary shadow
//! tables. Databases are copied one after another, so together they are near-simultaneous rather
//! than one snapshot: a mailbox can hold a little more than the server database knows of.
//!
//! The copies, with their manifest, become one archive (`archive`), which goes to each configured
//! destination. A destination drops its older archives only after it has the new one.

use std::{fs, io, path::Path, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use super::{
    ARCHIVE_FORMAT, ArchiveInfo, FORMAT, MANIFEST, Manifest, SERVER, archive, archive_time,
    consolidate, database_key, entry, inspect_mailbox, inspect_server, mailbox_path, metadata,
    open_regular, options, private_file, rename_new, s3::Bucket, settings::Settings,
    sync_directory,
};
use crate::{encryption, logging::Failure, secrets, storage, storage::Store};

/// A backup's archive: its file name, size in bytes and SHA-256.
#[derive(Clone, Debug)]
pub(crate) struct Archive {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// What a backup did: the archive it made, and each destination that does not have it, or could
/// not drop its older archives, as a failure category.
pub(crate) struct Report {
    pub archive: Archive,
    pub failures: Vec<String>,
}

const STAGE_PREFIX: &str = ".postroom-backup-";

/// Backs up the data directory of `store` to the destinations in `settings`. Fails as a whole when
/// no archive could be made; otherwise reports each destination that failed.
pub(crate) async fn run(
    store: &Store,
    settings: &Settings,
    cancel: &CancellationToken,
) -> Result<Report> {
    ensure!(settings.configured(), "No backup destination is set.");
    let root = store
        .root()
        .canonicalize()
        .context("Open the data directory")?;
    // Another backup's staging is left only by a process that stopped during one: this process
    // holds the backup lock.
    clear_stages(&root)?;
    let stage = stage_in(&root)?;
    let tree = stage.path().join("tree");
    storage::private_dir(&tree)?;

    let master = metadata(&secrets::key_path(&root))?
        .map(|_| secrets::existing_master_key(&root))
        .transpose()?;
    let master = master.as_ref();
    snapshot_live(&root, &tree, SERVER, master).await?;
    let users = inspect_server(&tree, master).await?;
    let mut files = vec![SERVER.to_owned()];
    for id in users {
        interrupted(cancel)?;
        let path = mailbox_path(id);
        // The mailbox's lease keeps its deletion from removing the file during the copy.
        let Some(mailbox) = store.existing_mailbox(id).await? else {
            continue;
        };
        snapshot_live(&root, &tree, &path, master).await?;
        drop(mailbox);
        inspect_mailbox(&tree, &path, master).await?;
        files.push(path);
    }
    interrupted(cancel)?;

    let encrypted = !settings.recipients.is_empty();
    let mut created = jiff::Timestamp::now();
    // Names count whole seconds: a backup right after another one waits for the next second.
    while let Some(dir) = &settings.local
        && metadata(&dir.join(archive_name(created, encrypted)))?.is_some()
    {
        tokio::time::sleep(Duration::from_millis(250)).await;
        created = jiff::Timestamp::now();
    }
    let name = archive_name(created, encrypted);
    let staged = tree.clone();
    let listed = files.clone();
    let entries = tokio::task::spawn_blocking(move || {
        listed
            .iter()
            .map(|path| entry(&staged, path))
            .collect::<Result<Vec<_>>>()
    })
    .await??;
    let manifest = Manifest {
        version: FORMAT,
        key: master.map(secrets::key_id),
        archive: Some(ArchiveInfo {
            version: ARCHIVE_FORMAT,
            created: created.to_string(),
            encrypted,
            recipients: settings.recipients.names.clone(),
        }),
        files: entries,
    };
    let mut file = private_file(&tree.join(MANIFEST))?;
    serde_json::to_writer_pretty(&mut file, &manifest)?;
    io::Write::write_all(&mut file, b"\n")?;
    file.sync_all()?;
    drop(file);
    manifest.validate_tree(&tree)?;

    let path = stage.path().join(&name);
    let order: Vec<String> = std::iter::once(MANIFEST.to_owned()).chain(files).collect();
    let mtime = u64::try_from(created.as_second()).unwrap_or_default();
    let written = {
        let (tree, path) = (tree.clone(), path.clone());
        let recipients = settings.recipients.clone();
        tokio::task::spawn_blocking(move || {
            let output = private_file(&path)?;
            let written = archive::write(&tree, &order, mtime, &recipients, output)?;
            // The copies are in the archive now; free their space before the uploads.
            fs::remove_dir_all(&tree).context("Remove the staged copies")?;
            ensure!(
                archive::digest(&path)? == written,
                "The archive did not read back as it was written."
            );
            Ok::<_, anyhow::Error>(written)
        })
        .await??
    };
    let made = Archive {
        name: name.clone(),
        size: written.size,
        sha256: written.sha256.clone(),
    };

    let mut failures = Vec::new();
    let keep = usize::try_from(settings.keep).unwrap_or(usize::MAX);
    if let Some(dir) = &settings.local {
        let (dir, path, name, written) = (dir.clone(), path.clone(), name.clone(), written.clone());
        let published = tokio::task::spawn_blocking(move || {
            publish_local(&path, &written, &dir, &name)
                .context("Could not write the archive to the backup directory")?;
            prune_local(&dir, keep)
                .context("Could not remove older archives from the backup directory")
        })
        .await?;
        match published {
            Ok(removed) => tracing::info!(removed, "Backup saved to the backup directory"),
            Err(error) => failures.push(Failure::of(&error).to_string()),
        }
    }
    if let Some(s3) = &settings.s3 {
        interrupted(cancel)?;
        let uploaded = async {
            let bucket = Bucket::open(s3)?;
            bucket.upload(&path, &name, &written, cancel).await?;
            bucket.prune(keep).await
        }
        .await;
        match uploaded {
            Ok(removed) => tracing::info!(removed, "Backup uploaded to S3"),
            Err(error) => failures.push(Failure::of(&error).to_string()),
        }
    }
    drop(stage);
    Ok(Report {
        archive: made,
        failures,
    })
}

fn interrupted(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        bail!("The backup was interrupted.");
    }
    Ok(())
}

/// `postroom-<UTC time>.tar`, with `.age` when encrypted, as in `postroom-20261213T020000Z.tar`.
pub(super) fn archive_name(created: jiff::Timestamp, encrypted: bool) -> String {
    let time = created.strftime("%Y%m%dT%H%M%SZ");
    if encrypted {
        format!("postroom-{time}.tar.age")
    } else {
        format!("postroom-{time}.tar")
    }
}

/// A private staging directory in the data directory, which has room for the copies.
fn stage_in(root: &Path) -> Result<TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(STAGE_PREFIX);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
        .tempdir_in(root)
        .context("Make the backup's staging directory")
}

fn clear_stages(root: &Path) -> Result<()> {
    for item in fs::read_dir(root)? {
        let item = item?;
        if item.file_name().to_string_lossy().starts_with(STAGE_PREFIX)
            && item.file_type()?.is_dir()
        {
            fs::remove_dir_all(item.path()).context("Remove an earlier backup's staging")?;
        }
    }
    Ok(())
}

/// Copies the live database `name` under `root` into the new file `name` under `tree`, and sets the
/// copy's journal mode to DELETE as a restore expects.
async fn snapshot_live(
    root: &Path,
    tree: &Path,
    name: &str,
    master: Option<&[u8; 32]>,
) -> Result<()> {
    let target = tree.join(name);
    if let Some(parent) = target.parent() {
        storage::private_dir(parent)?;
    }
    // VACUUM INTO writes into an empty file; made here, it is private from the start.
    drop(private_file(&target)?);
    let key = database_key(root, name, master)?;
    // A reader waits rather than fails while another connection recovers the WAL.
    let source = options(&root.join(name)).busy_timeout(Duration::from_secs(30));
    let mut db = encryption::connect(&source, key.as_ref())
        .await
        .context("Could not open a database to back it up")?;
    let copied = sqlx::query("VACUUM INTO ?")
        .bind(
            target
                .to_str()
                .context("The data directory's path is not UTF-8.")?,
        )
        .execute(&mut db)
        .await;
    let _ = sqlx::Connection::close(db).await;
    copied.context("Could not copy a database for the backup")?;
    consolidate(tree, name, master).await
}

/// Copies the archive at `archive` into `dir` as `name`: into a temporary file first, synced and
/// read back against `written`, then renamed into place. Earlier temporary files go first.
fn publish_local(archive: &Path, written: &archive::Written, dir: &Path, name: &str) -> Result<()> {
    storage::private_dir(dir)?;
    for item in fs::read_dir(dir)? {
        let item = item?;
        let file = item.file_name().to_string_lossy().into_owned();
        if file.starts_with(".postroom-")
            && file.ends_with(".partial")
            && item.file_type()?.is_file()
        {
            fs::remove_file(item.path())?;
        }
    }
    let partial = dir.join(format!(".{name}.partial"));
    let result = (|| {
        let mut target = private_file(&partial)?;
        io::copy(&mut open_regular(archive)?, &mut target)?;
        target.sync_all()?;
        drop(target);
        ensure!(
            archive::digest(&partial)? == *written,
            "The archive in the backup directory does not match its checksum."
        );
        rename_new(&partial, &dir.join(name))?;
        sync_directory(dir)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

/// Deletes all but the `keep` newest archives in `dir`. Other files stay.
fn prune_local(dir: &Path, keep: usize) -> Result<usize> {
    let mut names = Vec::new();
    for item in fs::read_dir(dir)? {
        let item = item?;
        if let Ok(name) = item.file_name().into_string()
            && archive_time(&name).is_some()
            && item.file_type()?.is_file()
        {
            names.push(name);
        }
    }
    // The UTC time in each name sorts them from oldest to newest.
    names.sort();
    let excess = names.len().saturating_sub(keep);
    for name in &names[..excess] {
        fs::remove_file(dir.join(name))?;
    }
    if excess > 0 {
        sync_directory(dir)?;
    }
    Ok(excess)
}

/// The archives in `dir`, oldest first. For tests.
#[cfg(test)]
pub(super) fn archives(dir: &Path) -> Result<Vec<std::path::PathBuf>> {
    let mut found: Vec<std::path::PathBuf> = fs::read_dir(dir)?
        .map(|item| item.map(|item| item.path()))
        .collect::<io::Result<_>>()?;
    found.retain(|path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| archive_time(name).is_some())
    });
    found.sort();
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup::restore, cli::Colors, encryption::State};

    fn console() -> crate::cli::Console {
        crate::cli::Console::new(Colors::Never)
    }

    /// A data directory with a server database and Alice's mailbox, which holds full-text and
    /// vector search rows.
    async fn data(root: &Path, encrypt: bool) -> Result<i64> {
        if encrypt {
            encryption::convert(root, true, console()).await?;
        }
        let store = Store::open(root.to_owned()).await?;
        let alice = store.provision("alice").await?;
        {
            let db = &store.mailbox(alice).await?.db;
            sqlx::raw_sql(
                "INSERT INTO message_search(rowid, subject, sender, recipients, text)
                     VALUES (7, 'Harbour schedule', 'sender@example.test', '', 'ferry times');
                 CREATE VIRTUAL TABLE probe_bits USING vec0(bits bit[16]);
                 INSERT INTO probe_bits(rowid, bits) VALUES (1, vec_bit(X'0F00')), (2, vec_bit(X'F000'));",
            )
            .execute(db)
            .await?;
            db.close().await;
        }
        store.server.close().await;
        Ok(alice)
    }

    async fn search(store: &Store, user: i64) -> Result<(Vec<i64>, Vec<i64>)> {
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
        Ok((words, nearest))
    }

    fn settings(local: &Path, recipients: Option<&str>, keep: u32) -> Settings {
        let mut settings = Settings::for_tests(local.to_owned(), recipients);
        settings.keep = keep;
        settings
    }

    #[tokio::test]
    #[allow(deprecated)]
    async fn a_live_server_backs_up_and_each_archive_restores() -> Result<()> {
        for encrypt in [false, true] {
            let scratch = tempfile::tempdir()?;
            let root = scratch.path().join("data");
            let alice = data(&root, encrypt).await?;
            let store = Store::open(root.clone()).await?;
            // A write that stays in the WAL, uncheckpointed, while the copy is made.
            let held = store.mailbox(alice).await?;
            sqlx::query("INSERT INTO message_search(rowid, subject, sender, recipients, text) VALUES (8, 'Harbour lights', '', '', '')")
                .execute(&held.db)
                .await?;
            let identity = age::x25519::Identity::generate();
            let recipient = identity.to_public().to_string();
            let identity_file = scratch.path().join("identity.txt");
            fs::write(
                &identity_file,
                age::secrecy::ExposeSecret::expose_secret(&identity.to_string()),
            )?;
            for recipients in [None, Some(recipient.as_str())] {
                let backups = scratch.path().join("backups");
                let report = run(
                    &store,
                    &settings(&backups, recipients, 7),
                    &CancellationToken::new(),
                )
                .await?;
                assert!(report.failures.is_empty(), "{:?}", report.failures);
                let archive = backups.join(&report.archive.name);
                assert_eq!(
                    report.archive.name.ends_with(".tar.age"),
                    recipients.is_some()
                );
                assert_eq!(fs::metadata(&archive)?.len(), report.archive.size);
                // No staging is left in the data directory.
                assert!(fs::read_dir(&root)?.all(|item| {
                    !item
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with(STAGE_PREFIX)
                }));
                let restored = scratch
                    .path()
                    .join(format!("restored-{}", report.archive.name));
                let key = encrypt.then(|| root.join("master.key"));
                let identity = recipients.map(|_| identity_file.as_path());
                assert_eq!(
                    restore(&archive, &restored, key.as_deref(), identity).await?,
                    1
                );
                let expected = if encrypt {
                    State::Encrypted
                } else {
                    State::Plain
                };
                assert_eq!(encryption::state(&restored.join(SERVER))?, expected);
                assert_eq!(
                    encryption::state(&restored.join(mailbox_path(alice)))?,
                    expected
                );
                let copy = Store::open(restored.clone()).await?;
                assert_eq!(search(&copy, alice).await?, (vec![7, 8], vec![2]));
                copy.server.close().await;
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn retention_prunes_only_after_a_new_archive_arrives() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().join("data");
        data(&root, false).await?;
        let store = Store::open(root.clone()).await?;
        let backups = scratch.path().join("backups");
        fs::create_dir(&backups)?;
        // Older archives and an unrelated file.
        for name in [
            "postroom-20250101T000000Z.tar",
            "postroom-20250102T000000Z.tar.age",
            "notes.txt",
        ] {
            fs::write(backups.join(name), b"synthetic")?;
        }
        let report = run(
            &store,
            &settings(&backups, None, 2),
            &CancellationToken::new(),
        )
        .await?;
        assert!(report.failures.is_empty());
        let names: Vec<String> = archives(&backups)?
            .iter()
            .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            [
                "postroom-20250102T000000Z.tar.age".to_owned(),
                report.archive.name.clone()
            ]
        );
        assert!(backups.join("notes.txt").exists());

        // A destination that cannot take the archive keeps what it had.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&backups, fs::Permissions::from_mode(0o500))?;
            let report = run(
                &store,
                &settings(&backups, None, 1),
                &CancellationToken::new(),
            )
            .await?;
            fs::set_permissions(&backups, fs::Permissions::from_mode(0o700))?;
            assert_eq!(report.failures.len(), 1);
            assert!(
                report.failures[0]
                    .starts_with("Could not write the archive to the backup directory"),
                "{:?}",
                report.failures
            );
            assert_eq!(archives(&backups)?.len(), 2);
        }
        Ok(())
    }

    #[test]
    fn archive_names_carry_the_utc_time() {
        let time: jiff::Timestamp = "2026-12-13T02:03:04Z".parse().unwrap();
        assert_eq!(archive_name(time, false), "postroom-20261213T020304Z.tar");
        assert_eq!(
            archive_name(time, true),
            "postroom-20261213T020304Z.tar.age"
        );
        assert!(archive_time("postroom-20261213T020304Z.tar.age").is_some());
        for name in [
            "postroom-20261213T020304Z.tar.gz",
            "postroom-2026121T020304Z.tar",
            ".postroom-20261213T020304Z.tar.partial",
            "other-20261213T020304Z.tar",
        ] {
            assert!(archive_time(name).is_none(), "{name}");
        }
    }

    #[tokio::test]
    async fn an_interrupted_backup_leaves_nothing_behind() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().join("data");
        data(&root, false).await?;
        let store = Store::open(root.clone()).await?;
        let backups = scratch.path().join("backups");
        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = run(&store, &settings(&backups, None, 7), &cancel)
            .await
            .err()
            .map(|e| e.to_string());
        assert_eq!(error.as_deref(), Some("The backup was interrupted."));
        assert!(!backups.exists());
        assert!(fs::read_dir(&root)?.all(|item| {
            !item
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(STAGE_PREFIX)
        }));
        Ok(())
    }
}
