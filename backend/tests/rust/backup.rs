use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    time::Duration,
};

use reqwest::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{
    Connection, SqliteConnection,
    sqlite::{SqliteConnectOptions, SqliteJournalMode},
};
use tokio::time::timeout;

use crate::{
    dav::{DavState, PASSWORD, USERNAME},
    openapi::elements,
    provider::HOST,
    support::{App, Process, eventually, string},
};

const DBS: [&str; 3] = [
    "server.sqlite",
    "users/1/postroom.sqlite",
    "users/2/postroom.sqlite",
];
const LIMIT: Duration = Duration::from_secs(20);

async fn cli(app: &App, data: &Path, command: &str, path: Option<&Path>, ok: bool) -> String {
    let mut child = app.command_at(data, [command]);
    if let Some(path) = path {
        child.arg(path);
    }
    run(child, command, ok).await
}

/// Restores `backup` into `data`, given master key file `key`: backups leave the key out.
async fn restore(app: &App, data: &Path, backup: &Path, key: Option<&Path>, ok: bool) -> String {
    let mut child = app.command_at(data, ["database:restore"]);
    child.arg(backup);
    if let Some(key) = key {
        child.arg("--master-key").arg(key);
    }
    run(child, "database:restore", ok).await
}

async fn run(mut child: tokio::process::Command, command: &str, ok: bool) -> String {
    let reply = timeout(LIMIT, child.output())
        .await
        .expect("backup CLI deadline")
        .unwrap();
    let log = String::from_utf8(reply.stderr).unwrap();
    assert_eq!(reply.status.success(), ok, "{command}: {log}");
    assert!(!log.contains("disposable-fixture-password"));
    log
}

fn digest(path: &Path) -> String {
    data_encoding::HEXLOWER.encode(&Sha256::digest(fs::read(path).unwrap()))
}

fn footprint(root: &Path) -> BTreeMap<String, String> {
    DBS.into_iter()
        .flat_map(|name| [name.to_owned(), format!("{name}-wal")])
        .map(|name| {
            let hash = digest(&root.join(&name));
            (name, hash)
        })
        .collect()
}

#[cfg(unix)]
fn private_tree(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let meta = path.metadata().unwrap();
    assert_eq!(
        meta.permissions().mode() & 0o777,
        if meta.is_dir() { 0o700 } else { 0o600 },
        "{}",
        path.display()
    );
    if meta.is_dir() {
        for item in fs::read_dir(path).unwrap() {
            private_tree(&item.unwrap().path());
        }
    }
}

fn copy(source: &Path, target: &Path) {
    fs::create_dir(target).unwrap();
    for item in fs::read_dir(source).unwrap() {
        let item = item.unwrap();
        let target = target.join(item.file_name());
        if item.file_type().unwrap().is_dir() {
            copy(&item.path(), &target);
        } else {
            fs::copy(item.path(), target).unwrap();
        }
    }
}

async fn invalid_snapshots(app: &App, backup: &Path, key: &Path, scratch: &Path) {
    let other_key = scratch.join("other.key");
    fs::write(&other_key, [9_u8; 32]).unwrap();
    for case in [
        "incomplete",
        "tampered",
        "traversal",
        "symlink",
        "missing-key",
        "wrong-key",
        "sqlite",
    ] {
        let broken = scratch.join(case);
        let target = scratch.join(format!("restore-{case}"));
        copy(backup, &broken);
        let manifest_path = broken.join("manifest.json");
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        let database = broken.join(DBS[1]);
        match case {
            "incomplete" => fs::remove_file(&manifest_path).unwrap(),
            "tampered" => {
                let mut bytes = fs::read(&database).unwrap();
                *bytes.last_mut().unwrap() ^= 1;
                fs::write(&database, bytes).unwrap();
            }
            "traversal" => {
                manifest["files"][0]["path"] = json!("../outside");
                fs::write(&manifest_path, manifest.to_string()).unwrap();
            }
            "symlink" => {
                #[cfg(unix)]
                {
                    fs::remove_file(&database).unwrap();
                    std::os::unix::fs::symlink(backup.join(DBS[1]), &database).unwrap();
                }
                #[cfg(not(unix))]
                continue;
            }
            "missing-key" | "wrong-key" => {}
            "sqlite" => {
                let bytes = b"synthetic corrupt database";
                fs::write(&database, bytes).unwrap();
                let entry = manifest["files"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|entry| entry["path"] == DBS[1])
                    .unwrap();
                entry["size"] = json!(bytes.len());
                entry["sha256"] = json!(digest(&database));
                fs::write(&manifest_path, manifest.to_string()).unwrap();
            }
            _ => unreachable!(),
        }
        let key = match case {
            "missing-key" => None,
            "wrong-key" => Some(other_key.as_path()),
            _ => Some(key),
        };
        restore(app, &target, &broken, key, false).await;
        assert!(!target.exists(), "{case}");
        assert!(fs::read_dir(scratch).unwrap().all(|item| {
            !item
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".postroom-stage-")
        }));
    }
}

async fn wal(source: &Path) -> Vec<SqliteConnection> {
    let mut connections = Vec::new();
    for (name, update) in DBS.into_iter().zip([
        "UPDATE river_job SET priority=3 WHERE kind='sync_dav'",
        "UPDATE accounts SET label='Calendar from WAL'",
        "UPDATE accounts SET label='Contacts from WAL'",
    ]) {
        let mut db = SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(source.join(name))
                .journal_mode(SqliteJournalMode::Wal),
        )
        .await
        .unwrap();
        sqlx::query("PRAGMA wal_autocheckpoint=0")
            .execute(&mut db)
            .await
            .unwrap();
        assert!(
            sqlx::query(update)
                .execute(&mut db)
                .await
                .unwrap()
                .rows_affected()
                > 0
        );
        connections.push(db);
    }
    // Keep the committed WAL frames present by holding the fixture connections.
    connections
}

#[cfg(unix)]
async fn held_cli(app: &App, scratch: &Path) {
    use rustix::{
        fs::{Mode, OFlags, open},
        io::Errno,
    };
    let fifo = scratch.join("waiting-password");
    assert!(
        std::process::Command::new("mkfifo")
            .args(["-m", "600"])
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    let mut process = app
        .command([
            "mail:account:add",
            "--user",
            "owner@example.test",
            "--username",
            "synthetic",
            "--host",
            "invalid",
            "--password-file",
            fifo.to_str().unwrap(),
        ])
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let writer = eventually("the CLI password reader", LIMIT, || async {
        match open(&fifo, OFlags::WRONLY | OFlags::NONBLOCK, Mode::empty()) {
            Ok(fd) => Some(fd),
            Err(Errno::NXIO) => None,
            Err(error) => panic!("open test FIFO: {error}"),
        }
    })
    .await;
    assert!(
        cli(
            app,
            app.path(),
            "database:backup",
            Some(&scratch.join("blocked-cli")),
            false
        )
        .await
        .contains("data directory is busy")
    );
    assert!(process.try_wait().unwrap().is_none());
    drop(writer);
    let output = timeout(LIMIT, process.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(!output.status.success());
    assert!(!String::from_utf8_lossy(&output.stderr).contains("disposable-fixture-password"));
}

#[tokio::test]
async fn backup_restore_keeps_wal_state_and_provider_credentials() {
    let scratch = tempfile::tempdir().unwrap();
    let scratch = scratch.path();
    let (peer, _state) = DavState::start(String::new()).await;
    let mut source = App::new();
    source.env("POSTROOM_PRIVATE_SERVERS", HOST);
    source.start("--http-only").await;
    let (alice, bob) = source.users().await;
    source.register("third").await;
    let mut jobs = Vec::new();
    for (user, kind) in [(&alice, "caldav"), (&bob, "carddav")] {
        let account = source
            .write(
                Method::POST,
                "/api/accounts",
                Some(user),
                json!({"type":kind,"label":kind,"url":format!("{}/dav/",peer.origin()),
                "username":USERNAME,"password":PASSWORD}),
                200,
            )
            .await;
        assert_eq!(account["id"], 1);
        let queue = source.get("/api/queue", Some(user), 200).await;
        let job = &queue["jobs"][0];
        assert_eq!(job["kind"], "sync_dav");
        jobs.push(job["id"].as_i64().unwrap());
    }
    assert!(
        cli(
            &source,
            source.path(),
            "database:backup",
            Some(&scratch.join("blocked-http")),
            false
        )
        .await
        .contains("data directory is busy")
    );
    assert_eq!(source.get("/health", None, 200).await, "ok");
    #[cfg(unix)]
    source.shutdown().await;
    #[cfg(not(unix))]
    source.stop().await;
    #[cfg(unix)]
    held_cli(&source, scratch).await;
    let empty = scratch.join("empty");
    cli(&source, &empty, "database:migrate", None, true).await;
    for (command, ready) in [
        ("queue:work", "Worker ready"),
        ("cron:run", "Scheduler ready"),
    ] {
        let mut background = Process::spawn(
            source.command_at(&empty, [command]),
            scratch.join(format!("{command}.log")),
        );
        background.ready(ready).await;
        assert!(
            cli(
                &source,
                &empty,
                "database:backup",
                Some(&scratch.join("blocked")),
                false
            )
            .await
            .contains("data directory is busy")
        );
        assert!(background.child.try_wait().unwrap().is_none());
        #[cfg(unix)]
        background.terminate().await;
        #[cfg(not(unix))]
        background.child.kill().await.unwrap();
    }
    let empty_backup = scratch.join("empty-backup");
    let empty_restore = scratch.join("empty-restored");
    cli(
        &source,
        &empty,
        "database:backup",
        Some(&empty_backup),
        true,
    )
    .await;
    cli(
        &source,
        &empty_restore,
        "database:restore",
        Some(&empty_backup),
        true,
    )
    .await;
    assert!(!empty_restore.join("master.key").exists());
    let connections = wal(source.path()).await;
    let before = footprint(source.path());
    for target in [
        source.path().join("nested"),
        scratch.join("missing-parent/new"),
        source.path().to_owned(),
    ] {
        cli(
            &source,
            source.path(),
            "database:backup",
            Some(&target),
            false,
        )
        .await;
    }
    let backup = scratch.join("backup");
    cli(
        &source,
        source.path(),
        "database:backup",
        Some(&backup),
        true,
    )
    .await;
    assert_eq!(footprint(source.path()), before);
    drop(connections);
    #[cfg(unix)]
    private_tree(&backup);
    let manifest: Value =
        serde_json::from_slice(&fs::read(backup.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["version"], 2);
    assert_eq!(
        elements(&manifest["files"])
            .iter()
            .map(|file| string(&file["path"]))
            .collect::<BTreeSet<_>>(),
        DBS.into_iter().collect()
    );
    // The key stays out of the backup, which names it.
    assert!(!backup.join("master.key").exists());
    assert_eq!(string(&manifest["key"]).len(), 16);
    let key = source.path().join("master.key");
    cli(
        &source,
        source.path(),
        "database:backup",
        Some(&backup),
        false,
    )
    .await;
    cli(
        &source,
        &backup,
        "database:backup",
        Some(&scratch.join("backup-copy")),
        false,
    )
    .await;
    cli(
        &source,
        source.path(),
        "database:restore",
        Some(&backup),
        false,
    )
    .await;
    cli(
        &source,
        &backup.join("nested"),
        "database:restore",
        Some(&backup),
        false,
    )
    .await;
    #[cfg(unix)]
    {
        let alias = scratch.join("alias");
        std::os::unix::fs::symlink(source.path(), &alias).unwrap();
        cli(
            &source,
            source.path(),
            "database:backup",
            Some(&alias.join("new")),
            false,
        )
        .await;
        let dangling = scratch.join("dangling");
        std::os::unix::fs::symlink(scratch.join("nonexistent"), &dangling).unwrap();
        cli(&source, &dangling, "database:restore", Some(&backup), false).await;
        assert!(dangling.is_symlink());
    }
    invalid_snapshots(&source, &backup, &key, scratch).await;
    let mut target = App::empty_destination();
    target.env("POSTROOM_PRIVATE_SERVERS", HOST);
    restore(&target, target.path(), &backup, Some(&key), true).await;
    assert!(!target.path().join("manifest.json").exists());
    #[cfg(unix)]
    private_tree(target.path());
    assert_eq!(digest(&target.path().join("master.key")), digest(&key));
    assert!(!target.path().join("users/3").exists());
    let db = target.db(None).await;
    let users: Vec<i64> = sqlx::query_scalar("SELECT id FROM users ORDER BY id")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(users, [1, 2, 3]);
    let restored: Vec<(i64, String, i64)> =
        sqlx::query_as("SELECT id,state,priority FROM river_job WHERE kind='sync_dav' ORDER BY id")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(
        restored,
        jobs.iter()
            .map(|&job| (job, "available".to_owned(), 3))
            .collect::<Vec<_>>()
    );
    let runs: Vec<(i64, i64)> =
        sqlx::query_as("SELECT job_id,user_id FROM job_runs ORDER BY user_id")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(runs, [(jobs[0], 1), (jobs[1], 2)]);
    target.start("--http-only").await;
    for (user, kind, label) in [
        (&alice, "caldav", "Calendar from WAL"),
        (&bob, "carddav", "Contacts from WAL"),
    ] {
        let accounts = target.get("/api/accounts", Some(user), 200).await;
        let [details] = elements(&accounts) else {
            panic!("expected one restored account");
        };
        assert_eq!(details["id"], 1);
        assert_eq!(details["type"], kind);
        assert_eq!(details["label"], label);
        assert_eq!(details["username"], USERNAME);
    }
    let mut worker = Process::spawn(
        target.command(["queue:work"]),
        target.path().join("backup-worker.log"),
    );
    worker.ready("Worker ready").await;
    for (user, job, kind) in [
        (&alice, jobs[0], "calendar"),
        (&bob, jobs[1], "address_book"),
    ] {
        eventually("restored DAV sync", LIMIT, || async {
            let queue = target.get("/api/queue", Some(user), 200).await;
            let record = elements(&queue["jobs"])
                .iter()
                .find(|row| row["id"] == job)?;
            assert!(!matches!(
                string(&record["state"]),
                "cancelled" | "discarded"
            ));
            (record["state"] == "completed").then_some(())
        })
        .await;
        let kinds: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT c.kind FROM items i JOIN collections c ON c.id=i.collection_id",
        )
        .fetch_all(&target.db(Some(user)).await)
        .await
        .unwrap();
        assert_eq!(kinds, [kind]);
    }
    #[cfg(unix)]
    worker.terminate().await;
}
