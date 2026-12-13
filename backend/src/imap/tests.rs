use std::time::Duration;

use anyhow::Result;
use async_imap::{Client, Session};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex};

use crate::{secrets, storage::Store, sync};

use super::{
    Connection, RawSource, Service, Settings, SyncScope, SyncStats, create, parse_server,
    raw_source, reconcile, service, watch,
};

const CAPABILITY: &str = "* CAPABILITY IMAP4rev1 SPECIAL-USE\r\n{tag} OK capability\r\n";
const INBOX_ONLY: &str = "* LIST () \"/\" \"INBOX\"\r\n{tag} OK listed\r\n";
const VALID_7: &str = "* OK [UIDVALIDITY 7] generation\r\n{tag} OK [READ-ONLY] opened\r\n";
const VALID_8: &str = "* OK [UIDVALIDITY 8] generation\r\n{tag} OK [READ-ONLY] opened\r\n";
const LIST: &str = "LIST \"\" \"*\" RETURN (SPECIAL-USE)";

/// A STATUS reply with UIDVALIDITY 7, as a server without CONDSTORE sends it.
fn plain_status(folder: &str, messages: u32, next: u32) -> String {
    format!(
        "* STATUS \"{folder}\" (UIDVALIDITY 7 UIDNEXT {next} MESSAGES {messages})\r\n{{tag}} OK status\r\n"
    )
}

/// A STATUS reply with UIDVALIDITY 7 and a HIGHESTMODSEQ.
fn condstore_status(folder: &str, modseq: u32, messages: u32, next: u32) -> String {
    format!(
        "* STATUS \"{folder}\" (UIDVALIDITY 7 UIDNEXT {next} MESSAGES {messages} HIGHESTMODSEQ {modseq})\r\n{{tag}} OK status\r\n"
    )
}

#[test]
fn setup_normalizes_legacy_addresses_and_rejects_embedded_credentials() {
    assert_eq!(
        parse_server("imap://mail.example.test:1143").unwrap(),
        ("mail.example.test".to_owned(), Some(1143), "starttls"),
    );
    assert_eq!(
        parse_server("MAIL.Example.Test:1993").unwrap(),
        ("mail.example.test".to_owned(), Some(1993), "tls"),
    );
    assert!(parse_server("imaps://reader:password@mail.example.test").is_err());
    assert!(parse_server("imaps://mail.example.test/INBOX").is_err());
    assert!(parse_server("http://mail.example.test").is_err());
}

struct TestStore {
    _directory: TempDir,
    store: Store,
    user: i64,
}

impl TestStore {
    async fn new() -> Result<Self> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().to_path_buf()).await?;
        let user = store.provision("alice").await?;
        Ok(Self {
            _directory: directory,
            store,
            user,
        })
    }

    async fn create(&self, host: &str) -> Result<Service> {
        let db = &self.store.mailbox(self.user).await?.db;
        let id = create(
            &self.store,
            db,
            self.user,
            &settings(host),
            "synthetic-password",
        )
        .await?;
        Ok(service(db, id).await?.unwrap())
    }
}

fn settings(host: &str) -> Settings {
    Settings {
        provider: "imap".into(),
        label: "Local mailbox".into(),
        email: "reader@example.test".into(),
        connection: Connection {
            host: host.into(),
            port: 993,
            security: "tls".into(),
            username: "reader".into(),
        },
        password: None,
    }
}

fn raw(subject: &str) -> String {
    format!(
        "From: Sender <sender@example.test>\r\nTo: reader@example.test\r\nSubject: {subject}\r\n\
         Message-ID: <{subject}@example.test>\r\n\
         MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"frame\"\r\n\r\n\
         --frame\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nUseful test text.\r\n\
         --frame\r\nContent-Type: application/octet-stream\r\n\
         Content-Disposition: attachment; filename=\"proof.bin\"\r\n\
         Content-Transfer-Encoding: base64\r\n\r\nZmFrZQ==\r\n--frame--\r\n",
    )
}

fn metadata(uid: u32, flags: &str, body: &str) -> String {
    format!(
        "* 1 FETCH (UID {uid} FLAGS ({flags}) RFC822.SIZE {} INTERNALDATE \"17-Jul-1996 02:44:25 -0700\")\r\n",
        body.len()
    )
}

fn body_line(uid: u32, body: &str) -> String {
    format!(
        "* 1 FETCH (UID {uid} BODY[]<0> {{{}}}\r\n{body})\r\n",
        body.len()
    )
}

fn body_reply(uid: u32, body: &str) -> String {
    bodies_reply(&[(uid, body)])
}

/// One batched body fetch's reply: each message, then the completion.
fn bodies_reply(bodies: &[(u32, &str)]) -> String {
    let lines: String = bodies
        .iter()
        .map(|&(uid, body)| body_line(uid, body))
        .collect();
    format!("{lines}{{tag}} OK fetched\r\n")
}

async fn scripted(
    steps: Vec<(&'static str, String)>,
) -> (Session<DuplexStream>, tokio::task::JoinHandle<()>) {
    let (client, server) = duplex(32_768);
    let task = tokio::spawn(async move {
        let mut io = BufReader::new(server);
        io.write_all(b"* OK fixture ready\r\n").await.unwrap();
        let mut line = String::new();
        io.read_line(&mut line).await.unwrap();
        let (tag, command) = line.trim_end().split_once(' ').unwrap();
        assert_eq!(command, "LOGIN \"reader\" \"fixture\"");
        io.write_all(format!("{tag} OK logged in\r\n").as_bytes())
            .await
            .unwrap();
        for (prefix, reply) in steps {
            line.clear();
            io.read_line(&mut line).await.unwrap();
            let (tag, request) = line.trim_end().split_once(' ').expect(prefix);
            assert!(
                request.starts_with(prefix),
                "expected {prefix}, got {request}"
            );
            io.write_all(reply.replace("{tag}", tag).as_bytes())
                .await
                .unwrap();
        }
    });
    let mut client = Client::new(client);
    client.read_response().await.unwrap().unwrap();
    let session = client.login("reader", "fixture").await.unwrap();
    (session, task)
}

async fn run_script(
    db: &sqlx::SqlitePool,
    service: &Service,
    steps: Vec<(&'static str, String)>,
) -> Result<SyncStats> {
    run_scoped(db, service, SyncScope::Account, steps).await
}

async fn run_scoped(
    db: &sqlx::SqlitePool,
    service: &Service,
    scope: SyncScope,
    steps: Vec<(&'static str, String)>,
) -> Result<SyncStats> {
    let (mut client, fixture) = scripted(steps).await;
    let result = reconcile::run(db, service, &mut client, None, scope).await;
    drop(client);
    fixture.await?;
    result
}

#[tokio::test]
async fn condstore_skips_unchanged_folders_and_fetches_only_changes() -> Result<()> {
    const CONDSTORE: &str =
        "* CAPABILITY IMAP4rev1 SPECIAL-USE CONDSTORE\r\n{tag} OK capability\r\n";
    let test = TestStore::new().await?;
    let service = test.create("mail.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let (two, nine, eleven) = (raw("two"), raw("nine"), raw("eleven"));
    // The folder's HIGHESTMODSEQ, message count and UIDNEXT.
    let opening = |modseq, messages, next| {
        vec![
            ("CAPABILITY", CONDSTORE.into()),
            (LIST, INBOX_ONLY.into()),
            (
                "STATUS \"INBOX\" (UIDVALIDITY UIDNEXT MESSAGES HIGHESTMODSEQ)",
                condstore_status("INBOX", modseq, messages, next),
            ),
        ]
    };

    // The first sync reads every message.
    let mut first = opening(10, 2, 10);
    first.extend([
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        (
            "UID SEARCH ALL",
            "* SEARCH 2 9\r\n{tag} OK searched\r\n".into(),
        ),
        (
            "UID FETCH 9,2 (UID FLAGS",
            format!(
                "{}{}{{tag}} OK flagged\r\n",
                metadata(2, "", &two),
                metadata(9, "", &nine)
            ),
        ),
        // New messages arrive in one batched fetch.
        (
            "UID FETCH 9,2 (UID BODY.PEEK[]",
            bodies_reply(&[(9, &nine), (2, &two)]),
        ),
    ]);
    assert_eq!(run_script(db, &service, first).await?.messages_imported, 2);
    let names: Vec<(String, String)> =
        sqlx::query_as("SELECT DISTINCT from_address,from_name FROM messages")
            .fetch_all(db)
            .await?;
    assert_eq!(names, [("sender@example.test".into(), "Sender".into())]);
    // New folders and messages tell connected clients to refresh mail.
    let mail_events = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM live_events WHERE topic='mail'")
            .fetch_one(db)
            .await
    };
    let after_import = mail_events().await?;
    assert!(after_import > 0);

    // An unchanged HIGHESTMODSEQ ends the folder at STATUS, and tells clients nothing.
    let stats = run_script(db, &service, opening(10, 2, 10)).await?;
    assert_eq!(mail_events().await?, after_import);
    assert_eq!(
        (
            stats.folders_synced,
            stats.messages_remote,
            stats.messages_imported
        ),
        (1, 2, 0)
    );

    // A changed folder reads the new UID and the UID whose flags changed, not the rest.
    let mut changed = opening(14, 3, 12);
    changed.extend([
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        (
            "UID SEARCH ALL",
            "* SEARCH 2 9 11\r\n{tag} OK searched\r\n".into(),
        ),
        (
            "UID FETCH 1:* (UID FLAGS) (CHANGEDSINCE 10)",
            "* 2 FETCH (UID 9 FLAGS (\\Seen) MODSEQ (13))\r\n{tag} OK changed\r\n".into(),
        ),
        (
            "UID FETCH 11,9 (UID FLAGS",
            format!(
                "{}{}{{tag}} OK flagged\r\n",
                metadata(9, "\\Seen", &nine),
                metadata(11, "", &eleven)
            ),
        ),
        ("UID FETCH 11 (UID BODY.PEEK[]", body_reply(11, &eleven)),
    ]);
    assert_eq!(
        run_script(db, &service, changed).await?.messages_imported,
        1
    );
    let state: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT NOT seen FROM placements WHERE uid=9),
                (SELECT highest_modseq FROM folders WHERE path='INBOX')",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(state, (0, 14));
    // The new Inbox arrival is recorded as a delivery Postroom saw; the first import's history is not.
    let observed: Vec<String> =
        sqlx::query_scalar("SELECT digest FROM reporter_observations WHERE NOT imported")
            .fetch_all(db)
            .await?;
    assert_eq!(
        observed,
        [data_encoding::HEXLOWER
            .encode(&<sha2::Sha256 as sha2::Digest>::digest(eleven.as_bytes()))]
    );
    Ok(())
}

#[tokio::test]
async fn reconciliation_recovers_holes_updates_flags_and_rebuilds_uid_validity() -> Result<()> {
    let test = TestStore::new().await?;
    let service = test.create("mail.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let low = raw("old");
    let high = raw("recent");
    let standard = [
        ("CAPABILITY", CAPABILITY.into()),
        (LIST, INBOX_ONLY.into()),
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        (
            "UID SEARCH ALL",
            "* SEARCH 2 9\r\n{tag} OK searched\r\n".into(),
        ),
        (
            "UID FETCH 9,2 (UID FLAGS",
            format!(
                "{}{}{{tag}} OK flagged\r\n",
                metadata(2, "", &low),
                metadata(9, "", &high)
            ),
        ),
    ];
    let mut interrupted = standard.to_vec();
    // The connection drops after the batch's first message: that one is kept.
    interrupted.push(("UID FETCH 9,2 (UID BODY.PEEK[]", body_line(9, &high)));
    assert!(run_script(db, &service, interrupted).await.is_err());
    let initial: (i64, u32) = sqlx::query_as("SELECT message_id,uid FROM placements")
        .fetch_one(db)
        .await?;
    assert_eq!(initial.1, 9);

    let mut resume = standard.to_vec();
    resume[4].0 = "UID FETCH 2,9 (UID FLAGS";
    resume.push(("UID FETCH 2 (UID BODY.PEEK[]", body_reply(2, &low)));
    let stats = run_script(db, &service, resume).await?;
    assert_eq!(
        (
            stats.folders_discovered,
            stats.folders_synced,
            stats.messages_remote,
            stats.messages_imported
        ),
        (1, 1, 2, 1)
    );
    let oldest: (i64, String, i64, Vec<u8>) = sqlx::query_as(
        "SELECT m.id,m.text,m.sent_at,a.data FROM placements p JOIN messages m ON m.id=p.message_id
         JOIN attachments a ON a.message_id=m.id WHERE p.uid=2",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(oldest.1.trim(), "Useful test text.");
    assert_eq!(oldest.2, 837596665);
    assert_eq!(oldest.3, b"fake");
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM message_search WHERE message_search MATCH 'Useful'"
        )
        .fetch_one(db)
        .await?,
        2
    );

    // The import kept the original source beside the message, read up to a size limit.
    let stored: (i64, Vec<u8>) = sqlx::query_as(
        "SELECT p.message_id,r.raw FROM placements p JOIN message_sources r ON r.message_id=p.message_id WHERE p.uid=9",
    )
    .fetch_one(db)
    .await?;
    assert_eq!(stored, (initial.0, high.as_bytes().to_vec()));
    assert!(matches!(
        raw_source(db, initial.0, high.len() - 1).await?,
        RawSource::TooLarge
    ));
    let RawSource::Ready { service_id, bytes } = raw_source(db, initial.0, high.len()).await?
    else {
        anyhow::bail!("source should be available at the exact limit");
    };
    assert_eq!((service_id, bytes), (service.id, high.as_bytes().to_vec()));

    run_script(db, &service, vec![
        ("CAPABILITY", CAPABILITY.into()),
        (LIST, "* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Sent) \"/\" \"Sent\"\r\n* LIST (\\Noselect) \"/\" \"Archive/&ZeVnLIqe-\"\r\n{tag} OK listed\r\n".into()),
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        ("UID SEARCH ALL", "* SEARCH 9\r\n{tag} OK searched\r\n".into()),
        ("UID FETCH 9 (UID FLAGS", format!("{}{{tag}} OK flagged\r\n", metadata(9, "\\seen \\Flagged custom", &high))),
        ("EXAMINE \"Sent\"", VALID_7.into()),
        ("UID SEARCH ALL", "* SEARCH 9\r\n{tag} OK searched\r\n".into()),
        ("UID FETCH 9 (UID FLAGS", format!("{}{{tag}} OK flagged\r\n", metadata(9, "", &high))),
        ("UID FETCH 9 (UID BODY.PEEK[]", body_reply(9, &high)),
    ]).await?;
    let state: Vec<(i64, bool, bool, String)> = sqlx::query_as(
        "SELECT p.message_id,NOT p.seen,p.flagged,f.name FROM placements p JOIN folders f ON f.id=p.folder_id ORDER BY f.name",
    ).fetch_all(db).await?;
    assert_eq!(
        state,
        [
            (initial.0, false, true, "INBOX".to_owned()),
            (initial.0, true, false, "Sent".to_owned())
        ]
    );
    let hidden: (String, bool) =
        sqlx::query_as("SELECT name,selectable FROM folders WHERE selectable=0")
            .fetch_one(db)
            .await?;
    assert_eq!(hidden, ("Archive/日本語".into(), false));

    let partial = vec![
        ("CAPABILITY", CAPABILITY.into()),
        (
            LIST,
            "* LIST () \"/\" \"INBOX\"\r\n{tag} NO failed\r\n".into(),
        ),
    ];
    assert!(run_script(db, &service, partial).await.is_err());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM folders")
            .fetch_one(db)
            .await?,
        3
    );
    let partial = vec![
        ("CAPABILITY", CAPABILITY.into()),
        (LIST, INBOX_ONLY.into()),
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        ("UID SEARCH ALL", "* SEARCH\r\n{tag} NO failed\r\n".into()),
    ];
    assert!(run_script(db, &service, partial).await.is_err());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT message_id FROM placements")
            .fetch_one(db)
            .await?,
        initial.0
    );

    run_script(
        db,
        &service,
        vec![
            ("CAPABILITY", CAPABILITY.into()),
            (LIST, INBOX_ONLY.into()),
            ("EXAMINE \"INBOX\"", VALID_8.into()),
            (
                "UID SEARCH ALL",
                "* SEARCH 9\r\n{tag} OK searched\r\n".into(),
            ),
            (
                "UID FETCH 9 (UID FLAGS",
                format!("{}{{tag}} OK flagged\r\n", metadata(9, "", &low)),
            ),
            ("UID FETCH 9 (UID BODY.PEEK[]", body_reply(9, &low)),
        ],
    )
    .await?;
    let last: (i64, u32, u32) =
        sqlx::query_as("SELECT message_id,uid,uid_validity FROM placements")
            .fetch_one(db)
            .await?;
    assert!(last.0 > initial.0);
    assert_eq!((last.1, last.2), (9, 8));
    assert!(matches!(
        raw_source(db, initial.0, usize::MAX).await?,
        RawSource::Missing
    ));
    assert_eq!(super::purge_orphans(db).await?, 0);
    sqlx::query(
        "UPDATE messages SET orphaned_at=unixepoch()-604801 WHERE id=? AND orphaned_at IS NOT NULL",
    )
    .bind(initial.0)
    .execute(db)
    .await?;
    assert_eq!(super::purge_orphans(db).await?, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM message_search WHERE message_search MATCH 'recent'"
        )
        .fetch_one(db)
        .await?,
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM attachments")
            .fetch_one(db)
            .await?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn replacement_fences_obsolete_provider_and_credentials_are_scoped() -> Result<()> {
    let test = TestStore::new().await?;
    let original = test.create("old.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    assert_ne!(
        original.account.secret.as_deref().unwrap(),
        b"synthetic-password"
    );
    assert_eq!(
        original.password(&test.store, test.user)?,
        "synthetic-password"
    );
    assert!(original.password(&test.store, test.user + 1).is_err());
    assert!(
        secrets::open(
            test.store.root(),
            test.user,
            "account:999",
            original.account.secret.as_deref().unwrap()
        )
        .is_err()
    );
    let changed = || crate::db::accounts::NewAccount {
        kind: Some(crate::db::accounts::Kind::Mail),
        host: Some("new.example.test"),
        port: Some(993),
        username: Some("reader"),
        security: Some(crate::db::accounts::Security::Tls),
        password: Some(b"replacement"),
        ..Default::default()
    };
    let mut tx = db.begin().await?;
    assert!(
        crate::db::accounts::update(
            &mut tx,
            &test.store,
            test.user,
            &original.account,
            changed()
        )
        .await?
    );
    assert!(
        !crate::db::accounts::update(
            &mut tx,
            &test.store,
            test.user,
            &original.account,
            changed()
        )
        .await?
    );
    tx.commit().await?;
    let stale = vec![("CAPABILITY", CAPABILITY.into()), (LIST, INBOX_ONLY.into())];
    assert!(run_script(db, &original, stale).await.is_err());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM folders")
            .fetch_one(db)
            .await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn provider_queue_deduplicates_per_service() -> Result<()> {
    let test = TestStore::new().await?;
    let first = test.create("first.example.test").await?;
    let second = test.create("second.example.test").await?;
    let first_lock = super::try_service_lock(&test.store, test.user, first.id)?.unwrap();
    assert!(super::try_service_lock(&test.store, test.user, first.id)?.is_none());
    assert!(super::try_service_lock(&test.store, test.user, second.id)?.is_some());
    drop(first_lock);
    assert!(super::try_service_lock(&test.store, test.user, first.id)?.is_some());
    let queue = sync::queue(test.store.clone())?;
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 2);
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 0);
    let one = sync::enqueue_service(&test.store, &queue, test.user, first.id).await?;
    let other = sync::enqueue_service(&test.store, &queue, test.user, second.id).await?;
    assert_ne!(one, other);
    sqlx::query("UPDATE river_job SET state='running' WHERE id=?")
        .bind(one)
        .execute(&test.store.server)
        .await?;
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 0);
    let follow = sync::enqueue_service(&test.store, &queue, test.user, first.id).await?;
    assert_ne!(follow, one);
    assert_eq!(
        sync::enqueue_service(&test.store, &queue, test.user, first.id).await?,
        follow
    );
    assert_eq!(
        sync::enqueue_configured(&test.store, &queue, test.user).await?,
        [follow, other]
    );
    Ok(())
}

#[tokio::test]
async fn sync_jobs_read_one_folder_every_folder_or_the_check() -> Result<()> {
    use sync::ImapSyncTrigger::{Idle, WatchStart};
    let test = TestStore::new().await?;
    let account = test.create("scoped.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let mut folders = Vec::new();
    for (path, role) in [("INBOX", "inbox"), ("Spam", "junk")] {
        folders.push(
            sqlx::query_scalar::<_, i64>(
                "INSERT INTO folders(account_id,path,name,role) VALUES (?,?,?,?) RETURNING id",
            )
            .bind(account.id)
            .bind(path)
            .bind(path)
            .bind(role)
            .fetch_one(db)
            .await?,
        );
    }
    let [inbox, junk] = folders[..] else {
        unreachable!()
    };
    let server = &test.store.server;
    let queue = sync::queue(test.store.clone())?;
    let scope = async |id: i64| -> Result<(Option<i64>, bool)> {
        Ok(sqlx::query_as(
            "SELECT json_extract(args,'$.folder_id'),coalesce(json_extract(args,'$.check'),0)
             FROM river_job WHERE id=?",
        )
        .bind(id)
        .fetch_one(server)
        .await?)
    };
    let jobs = async || -> Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='sync_imap'")
                .fetch_one(server)
                .await?,
        )
    };
    let watched = |path: &'static str, trigger| {
        sync::enqueue_watched_folder(&test.store, &queue, test.user, account.id, path, trigger)
    };

    // An IDLE notification queues a sync of its folder alone, once while it waits.
    let inbox_job = watched("INBOX", WatchStart).await?;
    assert_eq!(watched("INBOX", Idle).await?, inbox_job);
    assert_eq!(scope(inbox_job).await?, (Some(inbox), false));
    let junk_job = watched("Spam", Idle).await?;
    assert_eq!(scope(junk_job).await?, (Some(junk), false));
    // A folder the mailbox does not know yet gets a sync of every folder.
    let unknown = watched("Elsewhere", Idle).await?;
    assert_eq!(scope(unknown).await?, (None, false));

    // The scheduled check is due: a pending sync of every folder stands in for it.
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 0);
    sqlx::query("UPDATE river_job SET state='completed',finalized_at=CURRENT_TIMESTAMP WHERE id=?")
        .bind(unknown)
        .execute(server)
        .await?;
    // A folder's sync does not: the check is its own job.
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 1);
    let check: i64 = sqlx::query_scalar("SELECT max(id) FROM river_job")
        .fetch_one(server)
        .await?;
    assert_eq!(scope(check).await?, (None, true));
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 0);

    // A running folder sync may have read the folder before a new notification, and a check can
    // skip the folder's flag changes: neither stands in for the next notification.
    sqlx::query("UPDATE river_job SET state='running' WHERE id=?")
        .bind(inbox_job)
        .execute(server)
        .await?;
    let follow = watched("INBOX", Idle).await?;
    assert!(![inbox_job, junk_job, check].contains(&follow));
    assert_eq!(scope(follow).await?, (Some(inbox), false));

    // A requested sync of every folder is its own job, and stands in for every folder's.
    let all = sync::enqueue_service(&test.store, &queue, test.user, account.id).await?;
    assert_eq!(scope(all).await?, (None, false));
    let before = jobs().await?;
    watched("Spam", Idle).await?;
    watched("INBOX", Idle).await?;
    assert_eq!(sync::enqueue_due(&test.store, &queue).await?, 0);
    assert_eq!(jobs().await?, before);
    Ok(())
}

/// The scripted replies for a folder whose messages are `(uid, flags, source)`: a full pass reads
/// every message's flags, and the bodies of `new` ones.
fn full_pass(
    folder: &'static str,
    messages: &[(u32, &str, &str)],
    new: &[u32],
) -> Vec<(&'static str, String)> {
    let examine = match folder {
        "INBOX" => "EXAMINE \"INBOX\"",
        "Archive" => "EXAMINE \"Archive\"",
        "Old" => "EXAMINE \"Old\"",
        _ => unreachable!(),
    };
    let uids: String = messages.iter().map(|(uid, ..)| format!(" {uid}")).collect();
    let mut steps = vec![
        (examine, VALID_7.into()),
        (
            "UID SEARCH ALL",
            format!("* SEARCH{uids}\r\n{{tag}} OK searched\r\n"),
        ),
    ];
    if !messages.is_empty() {
        let flags: String = messages
            .iter()
            .map(|(uid, flags, source)| metadata(*uid, flags, source))
            .collect();
        steps.push(("UID FETCH ", format!("{flags}{{tag}} OK flagged\r\n")));
    }
    let bodies: Vec<(u32, &str)> = messages
        .iter()
        .rev()
        .filter(|(uid, ..)| new.contains(uid))
        .map(|&(uid, _, source)| (uid, source))
        .collect();
    if !bodies.is_empty() {
        steps.push(("UID FETCH ", bodies_reply(&bodies)));
    }
    steps
}

#[tokio::test]
async fn the_scheduled_check_reads_changed_folders_and_each_folder_fully_once_a_day() -> Result<()>
{
    let test = TestStore::new().await?;
    let service = test.create("checked.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let folders =
        "* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Archive) \"/\" \"Archive\"\r\n{tag} OK listed\r\n";
    let opening = || vec![("CAPABILITY", CAPABILITY.into()), (LIST, folders.into())];
    let (one, filed, later) = (raw("one"), raw("filed"), raw("later"));
    let inbox = [(1, "", one.as_str())];
    let archive = [(1, "", filed.as_str())];

    // A requested sync reads every folder in full, without STATUS.
    let mut requested = opening();
    requested.extend(full_pass("INBOX", &inbox, &[1]));
    requested.extend(full_pass("Archive", &archive, &[1]));
    run_script(db, &service, requested).await?;

    // The first check has no STATUS to compare yet, so it reads each folder once more.
    let inbox_status = (
        "STATUS \"INBOX\" (UIDVALIDITY UIDNEXT MESSAGES)",
        plain_status("INBOX", 1, 2),
    );
    let archive_status = |messages, next| {
        (
            "STATUS \"Archive\" (UIDVALIDITY UIDNEXT MESSAGES)",
            plain_status("Archive", messages, next),
        )
    };
    let mut first = opening();
    first.push(inbox_status.clone());
    first.extend(full_pass("INBOX", &inbox, &[]));
    first.push(archive_status(1, 2));
    first.extend(full_pass("Archive", &archive, &[]));
    run_scoped(db, &service, SyncScope::Check, first).await?;

    // Unchanged folders end at STATUS, also when their full pass is older than the six hours it
    // used to be.
    sqlx::query("UPDATE folders SET full_synced_at=unixepoch()-7*3600")
        .execute(db)
        .await?;
    let mut quiet = opening();
    quiet.extend([inbox_status.clone(), archive_status(1, 2)]);
    let stats = run_scoped(db, &service, SyncScope::Check, quiet).await?;
    assert_eq!(
        (
            stats.folders_synced,
            stats.messages_imported,
            stats.every_folder
        ),
        (2, 0, true)
    );

    // A new message raises the Archive's UIDNEXT: the check reads that folder.
    let archive = [(1, "", filed.as_str()), (2, "", later.as_str())];
    let mut arrival = opening();
    arrival.push(inbox_status.clone());
    arrival.push(archive_status(2, 3));
    arrival.extend(full_pass("Archive", &archive, &[2]));
    let stats = run_scoped(db, &service, SyncScope::Check, arrival).await?;
    assert_eq!(stats.messages_imported, 1);

    // A flag changed in the Archive shows in no STATUS. The folder's daily full pass reads it.
    let archive = [(1, "\\Seen", filed.as_str()), (2, "", later.as_str())];
    let mut unseen = opening();
    unseen.extend([inbox_status.clone(), archive_status(2, 3)]);
    run_scoped(db, &service, SyncScope::Check, unseen).await?;
    let seen = || async {
        sqlx::query_scalar::<_, bool>(
            "SELECT p.seen FROM placements p JOIN folders f ON f.id=p.folder_id
             WHERE f.path='Archive' AND p.uid=1",
        )
        .fetch_one(db)
        .await
    };
    assert!(!seen().await?);
    sqlx::query("UPDATE folders SET full_synced_at=unixepoch()-86401 WHERE path='Archive'")
        .execute(db)
        .await?;
    let mut daily = opening();
    daily.extend([inbox_status, archive_status(2, 3)]);
    daily.extend(full_pass("Archive", &archive, &[]));
    run_scoped(db, &service, SyncScope::Check, daily).await?;
    assert!(seen().await?);
    Ok(())
}

#[tokio::test]
async fn a_folder_sync_reads_that_folder_and_relists_a_folder_the_server_lost() -> Result<()> {
    let test = TestStore::new().await?;
    let service = test.create("watched.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let (one, two) = (raw("one"), raw("two"));
    let mut requested = vec![
        ("CAPABILITY", CAPABILITY.into()),
        (
            LIST,
            "* LIST () \"/\" \"INBOX\"\r\n* LIST () \"/\" \"Archive\"\r\n{tag} OK listed\r\n"
                .into(),
        ),
    ];
    requested.extend(full_pass("INBOX", &[(1, "", &one)], &[1]));
    requested.extend(full_pass("Archive", &[], &[]));
    run_script(db, &service, requested).await?;
    let folder = async |path: &str| -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT id FROM folders WHERE path=?")
            .bind(path)
            .fetch_one(db)
            .await?)
    };

    // New mail in the Inbox: its watcher's sync reads the Inbox alone, and notifies.
    let mut idle = vec![("CAPABILITY", CAPABILITY.into())];
    idle.extend(full_pass("INBOX", &[(1, "", &one), (2, "", &two)], &[2]));
    let stats = run_scoped(
        db,
        &service,
        SyncScope::Folder(folder("INBOX").await?),
        idle,
    )
    .await?;
    assert_eq!(
        (
            stats.folders_discovered,
            stats.folders_synced,
            stats.messages_imported,
            stats.every_folder
        ),
        (0, 1, 1, false)
    );
    let notified: Vec<u32> = sqlx::query_scalar(
        "SELECT p.uid FROM work w JOIN placements p ON w.target='message:'||p.message_id
         WHERE w.kind='notify'",
    )
    .fetch_all(db)
    .await?;
    assert_eq!(notified, [2]);

    // Another client renamed the watched Archive: the folder's sync lists the folders again and
    // checks each one.
    let mut renamed = vec![
        ("CAPABILITY", CAPABILITY.into()),
        ("EXAMINE \"Archive\"", "{tag} NO no such mailbox\r\n".into()),
        (
            LIST,
            "* LIST () \"/\" \"INBOX\"\r\n* LIST () \"/\" \"Old\"\r\n{tag} OK listed\r\n".into(),
        ),
        (
            "STATUS \"INBOX\" (UIDVALIDITY UIDNEXT MESSAGES)",
            plain_status("INBOX", 2, 3),
        ),
    ];
    renamed.extend(full_pass("INBOX", &[(1, "", &one), (2, "", &two)], &[]));
    renamed.push((
        "STATUS \"Old\" (UIDVALIDITY UIDNEXT MESSAGES)",
        plain_status("Old", 0, 1),
    ));
    renamed.extend(full_pass("Old", &[], &[]));
    let archive = folder("Archive").await?;
    let stats = run_scoped(db, &service, SyncScope::Folder(archive), renamed).await?;
    assert_eq!((stats.folders_discovered, stats.every_folder), (2, true));
    let paths: Vec<String> = sqlx::query_scalar("SELECT path FROM folders ORDER BY path")
        .fetch_all(db)
        .await?;
    assert_eq!(paths, ["INBOX", "Old"]);
    Ok(())
}

#[tokio::test]
async fn copies_left_from_an_earlier_uid_validity_are_replaced_not_reused() -> Result<()> {
    let test = TestStore::new().await?;
    let service = test.create("rebuilt.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let body = raw("kept");
    let script = |validity: &str| {
        vec![
            ("CAPABILITY", CAPABILITY.into()),
            (LIST, INBOX_ONLY.into()),
            ("EXAMINE \"INBOX\"", validity.to_owned()),
            (
                "UID SEARCH ALL",
                "* SEARCH 1\r\n{tag} OK searched\r\n".into(),
            ),
            (
                "UID FETCH 1 (UID FLAGS",
                format!("{}{{tag}} OK flagged\r\n", metadata(1, "", &body)),
            ),
            ("UID FETCH 1 (UID BODY.PEEK[]", body_reply(1, &body)),
        ]
    };
    run_script(db, &service, script(VALID_7)).await?;
    // A rebuild for UIDVALIDITY 8 that stopped after the folder took the new value, before it
    // deleted the old copies: they are not the folder's copies, even with the same UIDs.
    sqlx::query("UPDATE folders SET uid_validity=8")
        .execute(db)
        .await?;
    run_script(db, &service, script(VALID_8)).await?;
    let copies: Vec<(u32, u32)> = sqlx::query_as("SELECT uid_validity,uid FROM placements")
        .fetch_all(db)
        .await?;
    assert_eq!(copies, [(8, 1)]);
    Ok(())
}

#[tokio::test]
async fn arrivals_deduplicate_an_identity_across_a_users_services() -> Result<()> {
    let test = TestStore::new().await?;
    let first = test.create("first.example.test").await?;
    let second = test.create("second.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    for account in [&first, &second] {
        run_script(
            db,
            account,
            vec![
                ("CAPABILITY", CAPABILITY.into()),
                (LIST, INBOX_ONLY.into()),
                ("EXAMINE \"INBOX\"", VALID_7.into()),
                ("UID SEARCH ALL", "* SEARCH\r\n{tag} OK searched\r\n".into()),
            ],
        )
        .await?;
    }
    let body = raw("shared");
    let script = || {
        vec![
            ("CAPABILITY", CAPABILITY.into()),
            (LIST, INBOX_ONLY.into()),
            ("EXAMINE \"INBOX\"", VALID_7.into()),
            (
                "UID SEARCH ALL",
                "* SEARCH 1\r\n{tag} OK searched\r\n".into(),
            ),
            (
                "UID FETCH 1 (UID FLAGS",
                format!(
                    "{}{{tag}} OK flagged\r\n",
                    metadata(1, "\\Seen $Junk custom", &body)
                ),
            ),
            ("UID FETCH 1 (UID BODY.PEEK[]", body_reply(1, &body)),
        ]
    };
    let (a, b) = tokio::join!(
        run_script(db, &first, script()),
        run_script(db, &second, script())
    );
    a?;
    b?;
    assert_eq!(
        sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT (SELECT count(*) FROM placements WHERE seen AND junk AND keywords='[\"custom\"]'),
               (SELECT count(*) FROM messages),
               (SELECT count(*) FROM work WHERE kind='notify'),
               (SELECT count(*) FROM work WHERE kind IN ('classify','embed','highlight') AND due_at<=unixepoch())",
        )
        .fetch_one(db)
        .await?,
        (2, 1, 1, 3)
    );
    Ok(())
}

#[tokio::test]
async fn a_known_message_reaching_an_inbox_queues_its_tags_and_highlights_at_once() -> Result<()> {
    let test = TestStore::new().await?;
    let first = test.create("first.example.test").await?;
    let second = test.create("second.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    for account in [&first, &second] {
        run_script(
            db,
            account,
            vec![
                ("CAPABILITY", CAPABILITY.into()),
                (LIST, INBOX_ONLY.into()),
                ("EXAMINE \"INBOX\"", VALID_7.into()),
                ("UID SEARCH ALL", "* SEARCH\r\n{tag} OK searched\r\n".into()),
            ],
        )
        .await?;
    }
    let body = raw("moved");
    let script = || {
        vec![
            ("CAPABILITY", CAPABILITY.into()),
            (LIST, INBOX_ONLY.into()),
            ("EXAMINE \"INBOX\"", VALID_7.into()),
            (
                "UID SEARCH ALL",
                "* SEARCH 1\r\n{tag} OK searched\r\n".into(),
            ),
            (
                "UID FETCH 1 (UID FLAGS",
                format!("{}{{tag}} OK flagged\r\n", metadata(1, "\\Seen", &body)),
            ),
            ("UID FETCH 1 (UID BODY.PEEK[]", body_reply(1, &body)),
        ]
    };
    let inbox_work = async || -> Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT kind FROM work WHERE kind IN ('classify','highlight') ORDER BY kind",
        )
        .fetch_all(db)
        .await?)
    };
    run_script(db, &first, script()).await?;
    assert_eq!(inbox_work().await?, ["classify", "highlight"]);
    // The first copy's work ran. The stored message now reaches another Inbox, as mail moved there
    // does: it is no new arrival, and its tags and highlights queue all the same.
    sqlx::query("DELETE FROM work WHERE kind IN ('classify','highlight')")
        .execute(db)
        .await?;
    run_script(db, &second, script()).await?;
    assert_eq!(inbox_work().await?, ["classify", "highlight"]);
    Ok(())
}

#[tokio::test]
async fn mail_outside_the_inbox_is_embedded_but_neither_tagged_nor_highlighted() -> Result<()> {
    let test = TestStore::new().await?;
    let service = test.create("filed.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let folders =
        "* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Sent) \"/\" \"Sent\"\r\n{tag} OK listed\r\n";
    let empty = "* SEARCH\r\n{tag} OK searched\r\n";
    let one = "* SEARCH 1\r\n{tag} OK searched\r\n";
    let body = raw("filed");
    let fetched = || {
        [
            (
                "UID FETCH 1 (UID FLAGS",
                format!("{}{{tag}} OK flagged\r\n", metadata(1, "\\Seen", &body)),
            ),
            ("UID FETCH 1 (UID BODY.PEEK[]", body_reply(1, &body)),
        ]
    };
    let kinds = async || -> Result<Vec<String>> {
        Ok(sqlx::query_scalar("SELECT kind FROM work ORDER BY kind")
            .fetch_all(db)
            .await?)
    };
    let mut baseline = vec![("CAPABILITY", CAPABILITY.into()), (LIST, folders.into())];
    for folder in ["EXAMINE \"INBOX\"", "EXAMINE \"Sent\""] {
        baseline.extend([(folder, VALID_7.into()), ("UID SEARCH ALL", empty.into())]);
    }
    run_script(db, &service, baseline).await?;
    // Filed in Sent: searchable, but no model reads it.
    let mut filed = vec![
        ("CAPABILITY", CAPABILITY.into()),
        (LIST, folders.into()),
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        ("UID SEARCH ALL", empty.into()),
        ("EXAMINE \"Sent\"", VALID_7.into()),
        ("UID SEARCH ALL", one.into()),
    ];
    filed.extend(fetched());
    run_script(db, &service, filed).await?;
    assert_eq!(kinds().await?, ["embed"]);
    // Moved to the Inbox: tagged and highlighted there.
    let mut moved = vec![
        ("CAPABILITY", CAPABILITY.into()),
        (LIST, folders.into()),
        ("EXAMINE \"INBOX\"", VALID_7.into()),
        ("UID SEARCH ALL", one.into()),
    ];
    moved.extend(fetched());
    moved.extend([
        ("EXAMINE \"Sent\"", VALID_7.into()),
        ("UID SEARCH ALL", empty.into()),
    ]);
    run_script(db, &service, moved).await?;
    assert_eq!(kinds().await?, ["classify", "embed", "highlight"]);
    Ok(())
}

#[tokio::test]
async fn view_interests_share_targets_and_enforce_the_tenant_limit() -> Result<()> {
    let test = TestStore::new().await?;
    let first = test.create("first.example.test").await?;
    let second = test.create("second.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    for (service, wire, name, selectable) in [
        (first.id, "INBOX", "INBOX", true),
        (first.id, "Archive", "Archive", true),
        (first.id, "&ZeVnLIqe-", "日本語", true),
        (second.id, "Archive", "Archive", true),
        (second.id, "New", "New", true),
        (second.id, "Hidden", "Hidden", false),
    ] {
        sqlx::query("INSERT INTO folders(account_id,path,name,selectable) VALUES (?,?,?,?)")
            .bind(service)
            .bind(wire)
            .bind(name)
            .bind(selectable)
            .execute(db)
            .await?;
    }

    use super::{clear_view_interest, refresh_view_interest, set_view_interest, view::targets};
    assert!(set_view_interest(db, "a", "Archive", None).await?);
    assert!(set_view_interest(db, "b", "Archive", Some(first.id)).await?);
    assert!(set_view_interest(db, "c", "日本語", Some(first.id)).await?);
    assert!(!set_view_interest(db, "invalid", "Hidden", None).await?);
    assert!(!set_view_interest(db, "invalid", "New", Some(first.id)).await?);
    let (a, b) = tokio::join!(
        set_view_interest(db, "d", "Archive", Some(second.id)),
        set_view_interest(db, "e", "New", Some(second.id)),
    );
    assert_ne!(a?, b?);
    let current = targets(db).await?;
    assert_eq!(current.len(), 5);
    assert!(current.contains(&(first.id, first.generation, Some("&ZeVnLIqe-".into()))));
    assert_eq!(current.iter().filter(|row| row.2.is_none()).count(), 2);

    clear_view_interest(db, "a").await?;
    assert_eq!(targets(db).await?, current);
    assert!(set_view_interest(db, "b", "inbox", Some(first.id)).await?);
    assert_eq!(targets(db).await?.len(), 4);

    // A sleeping peer cannot revive an expired lease over another peer's cap.
    sqlx::query("UPDATE folder_watches SET expires_at=1 WHERE peer='c'")
        .execute(db)
        .await?;
    refresh_view_interest(db, "c").await?;
    assert_eq!(targets(db).await?.len(), 3);

    let bob = test.store.provision("bob").await?;
    let other = test.store.mailbox(bob).await?;
    assert!(!set_view_interest(&other.db, "c", "Archive", Some(first.id)).await?);
    assert!(targets(&other.db).await?.is_empty());

    // Junk is always watched too, as the Inbox is: new mail lands there.
    sqlx::query("INSERT INTO folders(account_id,path,name,role) VALUES (?,'Spam','Spam','junk')")
        .bind(second.id)
        .execute(db)
        .await?;
    let watched = targets(db).await?;
    assert_eq!(watched.len(), 4);
    assert!(watched.contains(&(second.id, second.generation, Some("Spam".into()))));
    Ok(())
}

#[tokio::test]
async fn idle_wakes_provider_queue_and_observes_disconnect() -> Result<()> {
    let test = TestStore::new().await?;
    let service = test.create("mail.example.test").await?;
    let db = &test.store.mailbox(test.user).await?.db;
    let inbox: i64 = sqlx::query_scalar(
        "INSERT INTO folders(account_id,path,name,role) VALUES (?,'INBOX','INBOX','inbox') RETURNING id",
    )
    .bind(service.id)
    .fetch_one(db)
    .await?;
    let queue = sync::queue(test.store.clone())?;
    let (client, server) = duplex(4096);
    let (close, disconnect) = tokio::sync::oneshot::channel();
    let fixture = tokio::spawn(async move {
        let mut io = BufReader::new(server);
        io.write_all(b"* OK fixture ready\r\n").await?;
        let mut line = String::new();
        io.read_line(&mut line).await?;
        let (tag, command) = line.trim_end().split_once(' ').unwrap();
        assert_eq!(command, "LOGIN \"reader\" \"fixture\"");
        io.write_all(format!("{tag} OK logged in\r\n").as_bytes())
            .await?;
        line.clear();
        io.read_line(&mut line).await?;
        let (_, command) = line.trim_end().split_once(' ').unwrap();
        assert_eq!(command, "IDLE");
        io.write_all(b"+ idling\r\n* 2 EXISTS\r\n* 1 EXPUNGE\r\n* 3 EXISTS\r\n")
            .await?;
        disconnect.await?;
        io.write_all(b"* BYE fixture closing\r\n").await?;
        Ok::<_, anyhow::Error>(())
    });
    let mut client = Client::new(client);
    client.read_response().await?.unwrap();
    let session = client.login("reader", "fixture").await.unwrap();
    let verify_queue = async {
        loop {
            let jobs: i64 =
                sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='sync_imap'")
                    .fetch_one(&test.store.server)
                    .await?;
            if jobs > 0 {
                assert_eq!(jobs, 1);
                // The notifications name the Inbox: its sync reads that folder alone.
                let folder: Option<i64> = sqlx::query_scalar(
                    "SELECT json_extract(args,'$.folder_id') FROM river_job WHERE kind='sync_imap'",
                )
                .fetch_one(&test.store.server)
                .await?;
                assert_eq!(folder, Some(inbox));
                let state: String =
                    sqlx::query_scalar("SELECT idle_state FROM accounts WHERE id=?")
                        .bind(service.id)
                        .fetch_one(db)
                        .await?;
                assert_eq!(state, "idle");
                close.send(()).unwrap();
                return Ok::<_, anyhow::Error>(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    };
    let (watch, verified) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(
            watch::idle_session(
                &test.store,
                &queue,
                db,
                test.user,
                &service,
                session,
                "INBOX"
            ),
            verify_queue
        )
    })
    .await?;
    verified?;
    assert!(watch.is_err());
    fixture.await??;
    Ok(())
}

#[tokio::test]
async fn a_waiting_request_takes_the_account_from_a_running_sync() -> Result<()> {
    let test = TestStore::new().await?;
    let account = test.create("busy.example.test").await?;
    let (store, user, id) = (test.store.clone(), test.user, account.id);
    let mut sync = super::SyncLock::try_acquire(&store, user, id)?.expect("first sync");
    assert!(super::SyncLock::try_acquire(&store, user, id)?.is_none());
    assert!(super::try_service_lock(&store, user, id)?.is_none());

    let waiter = tokio::spawn({
        let store = store.clone();
        async move { super::wait_service_lock(&store, user, id, Duration::from_secs(5)).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    // At its next folder the sync hands the account over and waits for it back.
    let resumed = tokio::spawn(async move {
        sync.yield_to_waiters().await?;
        anyhow::Ok(sync)
    });
    let request = waiter.await??.expect("the request gets the account");
    // While the sync waits, no second sync can start in the gap.
    assert!(super::SyncLock::try_acquire(&store, user, id)?.is_none());
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(!resumed.is_finished());
    drop(request);
    let _sync = resumed.await??;
    assert!(super::try_service_lock(&store, user, id)?.is_none());
    Ok(())
}
