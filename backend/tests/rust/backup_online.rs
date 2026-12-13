//! Backups of a running server to a local directory and to S3-compatible storage, and restores
//! from their archives.

use std::{
    ffi::OsString,
    fs,
    io::{BufReader, Read},
    path::{Path, PathBuf},
    time::Duration,
};

use age::secrecy::ExposeSecret;
use reqwest::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::timeout;

use crate::{
    fake_s3::{ACCESS_KEY, BUCKET, FakeS3, PROVIDER_DETAIL, SECRET_KEY, hex},
    openapi::elements,
    support::{App, User, response, string},
};

const LIMIT: Duration = Duration::from_secs(40);

fn digest(path: &Path) -> String {
    hex(&Sha256::digest(fs::read(path).unwrap()))
}

/// Runs the server binary on data directory `data`, and answers whether it succeeded, and its log.
async fn command(app: &App, data: &Path, args: &[OsString]) -> (bool, String) {
    let output = timeout(LIMIT, app.command_at(data, args).output())
        .await
        .expect("command deadline")
        .unwrap();
    let log = String::from_utf8(output.stderr).unwrap();
    for secret in [ACCESS_KEY, SECRET_KEY, PROVIDER_DETAIL] {
        assert!(!log.contains(secret), "the log quotes {secret}:\n{log}");
    }
    (output.status.success(), log)
}

fn args(items: &[&dyn AsRef<std::ffi::OsStr>]) -> Vec<OsString> {
    items.iter().map(|item| item.as_ref().to_owned()).collect()
}

/// The archive files in `dir`, oldest first.
fn archives(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap()
        .map(|item| item.unwrap().path())
        .filter(|path| {
            let name = path.file_name().unwrap().to_string_lossy();
            name.starts_with("postroom-") && (name.ends_with(".tar") || name.ends_with(".tar.age"))
        })
        .collect();
    found.sort();
    found
}

/// The entries of an archive, in order, and its manifest.
#[allow(deprecated)]
fn contents(archive: &Path, identity: Option<&age::x25519::Identity>) -> (Vec<String>, Value) {
    let file = BufReader::new(fs::File::open(archive).unwrap());
    let reader: Box<dyn Read> = match identity {
        Some(identity) => Box::new(
            age::Decryptor::new_buffered(file)
                .unwrap()
                .decrypt(std::iter::once(identity as &dyn age::Identity))
                .unwrap(),
        ),
        None => Box::new(file),
    };
    let mut tar = tar::Archive::new(reader);
    let mut paths = Vec::new();
    let mut manifest = Value::Null;
    for entry in tar.entries().unwrap() {
        let mut entry = entry.unwrap();
        let path = entry.path().unwrap().to_string_lossy().into_owned();
        assert_eq!(entry.header().mode().unwrap(), 0o600, "{path}");
        if path == "manifest.json" {
            manifest = serde_json::from_reader(&mut entry).unwrap();
        }
        paths.push(path);
    }
    (paths, manifest)
}

async fn status(app: &App, user: &User) -> Value {
    app.get("/api/admin/backups", Some(user), 200).await
}

/// Waits for a backup newer than `after` to succeed, and answers the backup state.
async fn succeeded(app: &App, owner: &User, after: &Value) -> Value {
    timeout(LIMIT, async {
        loop {
            let state = status(app, owner).await;
            assert!(state["lastFailure"].is_null(), "a backup failed: {state}");
            if !state["lastSuccess"].is_null()
                && state["lastSuccess"]["id"] != after["id"]
                && state["running"] == false
            {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("a backup in time")
}

/// A tar stream holding one entry `name`, a regular file or a symbolic link.
fn crafted_tar(name: &[u8], kind: tar::EntryType) -> Vec<u8> {
    let data = b"synthetic";
    let mut header = tar::Header::new_ustar();
    header.as_old_mut().name[..name.len()].copy_from_slice(name);
    header.set_entry_type(kind);
    header.set_mode(0o600);
    if kind == tar::EntryType::Symlink {
        header.set_link_name("/etc/hosts").unwrap();
        header.set_size(0);
    } else {
        header.set_size(data.len() as u64);
    }
    header.set_cksum();
    let mut bytes = header.as_bytes().to_vec();
    if kind != tar::EntryType::Symlink {
        bytes.extend_from_slice(data);
        bytes.resize(1024, 0);
    }
    bytes.extend_from_slice(&[0; 1024]);
    bytes
}

/// A live server, with its databases plain or SQLCipher-encrypted, backs up on its schedule and
/// on request to a local directory, while it serves. The archive is a tar, age-encrypted or not, and
/// restores with its identity and master key, and not otherwise.
#[allow(deprecated)]
async fn live_backup(encrypt_databases: bool, encrypt_archive: bool) {
    let scratch = tempfile::tempdir().unwrap();
    let scratch = scratch.path();
    let backups = scratch.join("backups");
    let identity = age::x25519::Identity::generate();
    let recipient = identity.to_public().to_string();
    let identity_file = scratch.join("identity.txt");
    fs::write(
        &identity_file,
        format!(
            "# A synthetic test identity\n{}\n",
            identity.to_string().expose_secret()
        ),
    )
    .unwrap();
    let mut app = App::new();
    app.env("POSTROOM_BACKUP_DIR", backups.to_str().unwrap());
    if encrypt_archive {
        app.env("POSTROOM_BACKUP_AGE_RECIPIENT", recipient.clone());
    }
    if encrypt_databases {
        app.env("POSTROOM_ENCRYPT_DATABASES", "true");
    }
    app.start("--all").await;
    let (owner, tenant) = app.users().await;
    app.write(
        Method::POST,
        "/api/tags",
        Some(&tenant),
        json!({"name":"Harbour","color":"blue","description":"Synthetic tag"}),
        200,
    )
    .await;

    // The scheduler queues a backup when the server starts, since none has run.
    let first = succeeded(&app, &owner, &Value::Null).await;
    assert_eq!(first["recent"][0]["trigger"], "scheduled");
    app.get("/api/admin/backups", Some(&tenant), 403).await;
    response(
        app.mutation(Method::POST, "/api/admin/backups", Some(&tenant)),
        403,
    )
    .await;
    // Back up now, while the server serves.
    let queued: Value = response(
        app.mutation(Method::POST, "/api/admin/backups", Some(&owner)),
        202,
    )
    .await
    .json()
    .await
    .unwrap();
    assert!(queued["jobId"].as_i64().is_some());
    app.get("/api/tags", Some(&tenant), 200).await;
    let state = succeeded(&app, &owner, &first["lastSuccess"]).await;
    let local = backups.canonicalize().unwrap();
    assert_eq!(
        state["destinations"],
        json!([{"kind":"local","location":local.to_str().unwrap()}])
    );
    assert_eq!(state["encrypted"], encrypt_archive);
    if encrypt_archive {
        assert_eq!(state["recipients"], json!([recipient]));
    }
    assert_eq!(
        (state["intervalHours"].clone(), state["keep"].clone()),
        (json!(24), json!(7))
    );
    assert_eq!(state["overdue"], false);
    assert_eq!(state["queued"], false);
    let last = &state["lastSuccess"];
    assert_eq!(last["trigger"], "requested");
    assert_eq!(
        state["nextRunAt"].as_i64().unwrap(),
        last["startedAt"].as_i64().unwrap() + 24 * 3_600_000
    );
    let audit = app.get("/api/admin/audit", Some(&owner), 200).await;
    assert!(elements(&audit).iter().any(|entry| {
        entry["action"] == "backup.request" && entry["actor_email"] == "owner@example.test"
    }));

    let found = archives(&backups);
    assert_eq!(found.len(), 2);
    let latest = backups.join(string(&last["archive"]));
    assert_eq!(found[1], latest);
    assert_eq!(
        latest.to_string_lossy().ends_with(".tar.age"),
        encrypt_archive
    );
    assert_eq!(
        fs::metadata(&latest).unwrap().len(),
        last["size"].as_u64().unwrap()
    );
    assert_eq!(digest(&latest), string(&last["sha256"]));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&latest).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&backups).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
    assert!(fs::read_dir(&backups).unwrap().all(|item| {
        !item
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".partial")
    }));
    // An encrypted archive holds an age file; inside, the manifest comes first.
    let head = fs::read(&latest).unwrap();
    assert_eq!(
        head.starts_with(b"age-encryption.org/v1\n"),
        encrypt_archive
    );
    let (paths, manifest) = contents(&latest, encrypt_archive.then_some(&identity));
    assert_eq!(paths[0], "manifest.json");
    assert!(paths.contains(&"server.sqlite".to_owned()));
    assert!(paths.contains(&format!("users/{}/postroom.sqlite", tenant.id)));
    assert!(!paths.iter().any(|path| path.contains("master.key")));
    assert_eq!(manifest["version"], 2);
    assert_eq!(manifest["archive"]["version"], 1);
    assert_eq!(manifest["archive"]["encrypted"], encrypt_archive);
    // A server makes its master key when it first needs one.
    if app.path().join("master.key").exists() {
        assert_eq!(string(&manifest["key"]).len(), 16);
    } else {
        assert!(!encrypt_databases && manifest["key"].is_null());
    }
    if encrypt_archive {
        assert_eq!(manifest["archive"]["recipients"], json!([recipient]));
    }
    for file in elements(&manifest["files"]) {
        assert_eq!(string(&file["sha256"]).len(), 64);
    }

    let log = fs::read_to_string(app.path().join("test-server.log")).unwrap();
    assert_eq!(
        log.contains("Backups are not encrypted"),
        !encrypt_archive,
        "{log}"
    );
    if !encrypt_databases {
        // Back up now needs a recent proof of identity.
        let db = app.db(None).await;
        sqlx::query("UPDATE sessions SET verified_at = 0")
            .execute(&db)
            .await
            .unwrap();
        let refused: Value = response(
            app.mutation(Method::POST, "/api/admin/backups", Some(&owner)),
            403,
        )
        .await
        .json()
        .await
        .unwrap();
        assert_eq!(refused["code"], "verification-required");
    }

    // Refused restores leave nothing behind.
    let key = app.path().join("master.key");
    let other_identity = scratch.join("other-identity.txt");
    fs::write(
        &other_identity,
        age::x25519::Identity::generate()
            .to_string()
            .expose_secret(),
    )
    .unwrap();
    let other_key = scratch.join("other.key");
    fs::write(&other_key, [9_u8; 32]).unwrap();
    let truncated = scratch.join(format!(
        "truncated-{}",
        latest.file_name().unwrap().to_string_lossy()
    ));
    let bytes = fs::read(&latest).unwrap();
    fs::write(&truncated, &bytes[..bytes.len() * 3 / 5]).unwrap();
    let key_args = |key: &Path| {
        if encrypt_databases {
            args(&[&"--master-key", &key])
        } else {
            Vec::new()
        }
    };
    let identity_args = |identity: &Path| {
        if encrypt_archive {
            args(&[&"--identity", &identity])
        } else {
            Vec::new()
        }
    };
    let mut refusals = vec![(
        truncated.clone(),
        [key_args(&key), identity_args(&identity_file)].concat(),
        "damaged or incomplete",
    )];
    if encrypt_archive {
        refusals.push((
            latest.clone(),
            [key_args(&key), identity_args(&other_identity)].concat(),
            "does not open the archive",
        ));
        refusals.push((latest.clone(), key_args(&key), "--identity"));
    }
    if encrypt_databases {
        refusals.push((
            latest.clone(),
            [key_args(&other_key), identity_args(&identity_file)].concat(),
            "This master key is not the backup's",
        ));
    } else {
        for (name, kind) in [
            (&b"../outside"[..], tar::EntryType::Regular),
            (b"server.sqlite", tar::EntryType::Symlink),
            (b"users/1/../../outside", tar::EntryType::Regular),
        ] {
            let crafted = scratch.join(format!("crafted-{}.tar", refusals.len()));
            fs::write(&crafted, crafted_tar(name, kind)).unwrap();
            refusals.push((crafted, Vec::new(), "unexpected entry"));
        }
    }
    for (index, (archive, extra, reason)) in refusals.into_iter().enumerate() {
        let target = scratch.join(format!("refused-{index}"));
        let (ok, log) = command(
            &app,
            &target,
            &[args(&[&"database:restore", &archive]), extra].concat(),
        )
        .await;
        assert!(!ok && log.contains(reason), "{reason}: {log}");
        assert!(!target.exists());
        assert!(!scratch.join("outside").exists());
        assert!(fs::read_dir(scratch).unwrap().all(|item| {
            !item
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".postroom-stage-")
        }));
    }

    // The right identity and master key restore it, and a server starts on the copy.
    let mut target = App::empty_destination();
    let (ok, log) = command(
        &app,
        target.path(),
        &[
            args(&[&"database:restore", &latest]),
            key_args(&key),
            identity_args(&identity_file),
        ]
        .concat(),
    )
    .await;
    assert!(ok, "{log}");
    assert!(!target.path().join("manifest.json").exists());
    target.start("--http-only").await;
    let tags = target.get("/api/tags", Some(&tenant), 200).await;
    assert!(elements(&tags).iter().any(|tag| tag["name"] == "Harbour"));
    let account = target.get("/api/account", Some(&owner), 200).await;
    assert_eq!(account["email"], "owner@example.test");
}

#[tokio::test]
async fn plain_databases_back_up_to_a_tar_archive() {
    live_backup(false, false).await;
}

#[tokio::test]
async fn encrypted_databases_back_up_to_an_age_archive() {
    live_backup(true, true).await;
}

/// The S3 path, against a fake on loopback: a large archive goes up in parts, a failed part aborts
/// the upload and keeps the last good archive, and pruning follows only a success. No credential
/// or provider text reaches the log.
#[tokio::test]
async fn s3_backups_go_in_parts_and_a_failure_aborts_and_keeps_the_last_archive() {
    let fake = FakeS3::start().await;
    let scratch = tempfile::tempdir().unwrap();
    let backups = scratch.path().join("backups");
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, tenant) = app.users().await;
    app.write(
        Method::POST,
        "/api/tags",
        Some(&tenant),
        json!({"name":"Harbour","color":"blue","description":"Synthetic tag"}),
        200,
    )
    .await;
    // Incompressible ballast makes the archive larger than one part.
    let db = app.db(Some(&tenant)).await;
    sqlx::raw_sql(
        "CREATE TABLE ballast(data BLOB); INSERT INTO ballast VALUES (randomblob(12 * 1024 * 1024));",
    )
    .execute(&db)
    .await
    .unwrap();
    db.close().await;
    for (name, value) in [
        ("POSTROOM_BACKUP_DIR", backups.to_str().unwrap().to_owned()),
        ("POSTROOM_BACKUP_S3_URL", format!("s3://{BUCKET}/nightly")),
        ("POSTROOM_BACKUP_S3_ENDPOINT", fake.origin.clone()),
        ("POSTROOM_BACKUP_S3_REGION", "eu-central-1".to_owned()),
        ("POSTROOM_BACKUP_KEEP", "1".to_owned()),
        ("AWS_ACCESS_KEY_ID", ACCESS_KEY.to_owned()),
        ("AWS_SECRET_ACCESS_KEY", SECRET_KEY.to_owned()),
        ("RUST_LOG", "info".to_owned()),
    ] {
        app.env(name, value);
    }
    let backup = args(&[&"database:backup", &"--to-configured"]);

    let (ok, log) = command(&app, app.path(), &backup).await;
    assert!(ok, "{log}");
    assert!(log.contains("Backups are not encrypted"), "{log}");
    let [first] = &archives(&backups)[..] else {
        panic!("expected one local archive")
    };
    let first_key = format!("nightly/{}", first.file_name().unwrap().to_string_lossy());
    {
        let bucket = fake.bucket.lock().unwrap();
        for request in [
            "POST create",
            "PUT part 1",
            "PUT part 2",
            "POST complete",
            "HEAD object",
            "GET list",
        ] {
            assert!(
                bucket.requests.iter().any(|r| r == request),
                "{request}: {:?}",
                bucket.requests
            );
        }
        assert!(!bucket.requests.iter().any(|r| r == "PUT object"));
        let object = &bucket.objects[&first_key];
        // The same bytes as the local archive, with their checksum.
        assert_eq!(hex(&Sha256::digest(&object.data)), digest(first));
        assert_eq!(object.sha256.as_deref(), Some(digest(first).as_str()));
        assert!(bucket.uploads.is_empty());
    }
    // Objects that are not this prefix's archives stay.
    for key in [
        "nightly/notes.txt",
        "nightly/older/postroom-20250101T000000Z.tar",
        "other/postroom-20250101T000000Z.tar",
    ] {
        fake.put(key, b"synthetic");
    }

    // A part that keeps failing aborts the upload: the bucket keeps its last archive.
    fake.bucket.lock().unwrap().fail_part = Some(2);
    let (ok, log) = command(&app, app.path(), &backup).await;
    assert!(!ok, "{log}");
    assert!(
        log.contains("Could not upload the archive to S3: S3 returned HTTP 500"),
        "{log}"
    );
    {
        let bucket = fake.bucket.lock().unwrap();
        assert!(bucket.requests.iter().any(|r| r == "DELETE abort"));
        assert!(bucket.uploads.is_empty());
        assert!(bucket.objects.contains_key(&first_key));
    }
    assert_eq!(fake.keys().len(), 4);
    // The local directory has the new archive, and only it: KEEP is 1.
    let [second] = &archives(&backups)[..] else {
        panic!("expected one local archive")
    };
    assert_ne!(second, first);
    let state = status(&app, &owner).await;
    let failure = string(&state["lastFailure"]["failure"]);
    assert!(failure.contains("S3 returned HTTP 500"), "{failure}");
    assert_eq!(state["lastFailure"]["trigger"], "command");

    // The next success replaces it.
    fake.bucket.lock().unwrap().fail_part = None;
    let (ok, log) = command(&app, app.path(), &backup).await;
    assert!(ok, "{log}");
    let [third] = &archives(&backups)[..] else {
        panic!("expected one local archive")
    };
    let third_key = format!("nightly/{}", third.file_name().unwrap().to_string_lossy());
    assert_eq!(
        fake.keys(),
        [
            "nightly/notes.txt".to_owned(),
            "nightly/older/postroom-20250101T000000Z.tar".to_owned(),
            third_key,
            "other/postroom-20250101T000000Z.tar".to_owned(),
        ]
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
    );
    let state = status(&app, &owner).await;
    assert_eq!(
        state["lastSuccess"]["archive"],
        third.file_name().unwrap().to_str().unwrap()
    );
    assert!(state["running"] == false && state["queued"] == false);
}
