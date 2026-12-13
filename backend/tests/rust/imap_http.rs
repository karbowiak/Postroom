use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

use reqwest::Method;
use serde_json::json;
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

use crate::{
    openapi::elements,
    provider::{HOST, Peer, ca_file, tls_acceptor},
    support::{App, Process, User, eventually, response},
};

pub const ACCOUNTS: &str = "/api/accounts";
pub const PASSWORD: &str = "discardable-fixture-password";
pub const RAW: &str = concat!(
    "From: Sender <sender@example.test>\r\nTo: reader@example.test\r\n",
    "Message-ID: <proof@example.test>\r\nSubject: Synthetic proof\r\n",
    "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"frame\"\r\n\r\n",
    "--frame\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nUseful café text\r\n",
    "--frame\r\nContent-Type: application/octet-stream\r\n",
    "Content-Disposition: attachment; filename*=UTF-8''l%C3%A9af.bin\r\n",
    "Content-Transfer-Encoding: base64\r\n\r\nZmFrZQ==\r\n--frame--\r\n",
);
const LIMIT: Duration = Duration::from_secs(22);

pub type Messages = BTreeMap<u32, (String, String)>;
pub type Folders = BTreeMap<String, (u32, Messages)>;

pub struct Imap {
    pub folders: Mutex<Folders>,
    pub drop_uid: AtomicU32,
    pub enable_idle: AtomicBool,
    idlers: Mutex<BTreeMap<String, usize>>,
    idle_started: Mutex<Vec<String>>,
}

impl Imap {
    pub async fn starttls() -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            folders: Mutex::new(BTreeMap::from([(
                "INBOX".into(),
                (
                    42,
                    BTreeMap::from([(99, (RAW.into(), r"\Flagged local".into()))]),
                ),
            )])),
            drop_uid: AtomicU32::new(0),
            enable_idle: AtomicBool::new(false),
            idlers: Mutex::default(),
            idle_started: Mutex::default(),
        });
        let peer = Peer::tcp({
            let state = state.clone();
            let tls = tls_acceptor();
            move |stream| {
                let state = state.clone();
                let tls = tls.clone();
                async move {
                    if let Err(error) = async {
                        let mut stream = BufReader::new(stream);
                        stream.write_all(b"* OK fixture ready\r\n").await?;
                        let mut line = String::new();
                        if stream.read_line(&mut line).await? == 0 {
                            return Ok::<(), io::Error>(());
                        }
                        let (tag, command) = line.trim_end().split_once(' ').unwrap();
                        assert_eq!(command, "STARTTLS");
                        stream
                            .write_all(format!("{tag} OK upgrade\r\n").as_bytes())
                            .await?;
                        let secure = tls.accept(stream.into_inner()).await?;
                        state.session(secure).await
                    }
                    .await
                    {
                        assert!(
                            matches!(
                                error.kind(),
                                io::ErrorKind::ConnectionReset
                                    | io::ErrorKind::BrokenPipe
                                    | io::ErrorKind::UnexpectedEof
                            ),
                            "synthetic IMAP session: {error}"
                        );
                    }
                }
            }
        })
        .await;
        (peer, state)
    }

    fn idlers(&self, folder: &str) -> usize {
        self.idlers
            .lock()
            .unwrap()
            .get(folder)
            .copied()
            .unwrap_or(0)
    }

    async fn session(&self, stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
        let mut io = BufReader::new(stream);
        let mut line = String::new();
        let mut folder = String::new();
        while io.read_line(&mut line).await? != 0 {
            let (tag, command) = line.trim_end().split_once(' ').unwrap();
            let reply = match command {
                login if login.starts_with("LOGIN ") => {
                    assert_eq!(
                        login,
                        format!("LOGIN \"reader\" \"{PASSWORD}\""),
                        "synthetic IMAP credentials"
                    );
                    String::new()
                }
                examine if examine.starts_with("EXAMINE \"") => {
                    folder = examine
                        .strip_prefix("EXAMINE \"")
                        .unwrap()
                        .strip_suffix('"')
                        .unwrap()
                        .to_owned();
                    let folders = self.folders.lock().unwrap();
                    let (validity, messages) = &folders[&folder];
                    format!(
                        "* {} EXISTS\r\n* OK [UIDVALIDITY {validity}] validity\r\n",
                        messages.len()
                    )
                }
                "CAPABILITY" => {
                    let idle = if self.enable_idle.load(Ordering::SeqCst) {
                        " IDLE"
                    } else {
                        ""
                    };
                    format!("* CAPABILITY IMAP4rev1 SPECIAL-USE{idle}\r\n")
                }
                r#"LIST "" "*" RETURN (SPECIAL-USE)"# => self
                    .folders
                    .lock()
                    .unwrap()
                    .keys()
                    .map(|name| format!("* LIST () \"/\" \"{name}\"\r\n"))
                    .collect(),
                "UID SEARCH ALL" => {
                    let folders = self.folders.lock().unwrap();
                    let uids: Vec<_> = folders[&folder].1.keys().map(u32::to_string).collect();
                    format!("* SEARCH {}\r\n", uids.join(" "))
                }
                "IDLE" => {
                    io.write_all(b"+ idling\r\n* 2 EXISTS\r\n").await?;
                    *self
                        .idlers
                        .lock()
                        .unwrap()
                        .entry(folder.clone())
                        .or_default() += 1;
                    self.idle_started.lock().unwrap().push(folder.clone());
                    let mut done = String::new();
                    let end = io.read_line(&mut done).await;
                    *self.idlers.lock().unwrap().get_mut(&folder).unwrap() -= 1;
                    if end? == 0 {
                        return Ok(());
                    }
                    assert_eq!(done.trim_end(), "DONE");
                    String::new()
                }
                "LOGOUT" => {
                    io.write_all(
                        format!("* BYE fixture closing\r\n{tag} OK logout\r\n").as_bytes(),
                    )
                    .await?;
                    return Ok(());
                }
                fetch if fetch.starts_with("UID FETCH ") => {
                    let mut fields = fetch.splitn(4, ' ');
                    let uids = fields.nth(2).unwrap();
                    let items = fields.next().unwrap();
                    // The reply is built under the lock and written after it is released.
                    let (reply, dropped) = {
                        let folders = self.folders.lock().unwrap();
                        let messages = &folders[&folder].1;
                        if items == "(UID FLAGS RFC822.SIZE INTERNALDATE)" {
                            let reply = uids.split(',').enumerate().map(|(index,uid)|{
                                let (raw,flags)=&messages[&uid.parse::<u32>().unwrap()];
                                format!("* {} FETCH (UID {uid} FLAGS ({flags}) RFC822.SIZE {} INTERNALDATE \"17-Jul-1996 02:44:25 -0700\")\r\n",index+1,raw.len())
                            }).collect();
                            (reply, false)
                        } else {
                            assert!(items.starts_with("(UID BODY.PEEK[]<0."));
                            // A batch of messages; the drop UID ends the connection after those before it.
                            let mut reply = String::new();
                            let mut dropped = false;
                            for (index, uid) in uids.split(',').enumerate() {
                                let uid = uid.parse::<u32>().unwrap();
                                if self
                                    .drop_uid
                                    .compare_exchange(uid, 0, Ordering::SeqCst, Ordering::SeqCst)
                                    .is_ok()
                                {
                                    dropped = true;
                                    break;
                                }
                                let (raw, _) = &messages[&uid];
                                reply.push_str(&format!(
                                    "* {} FETCH (UID {uid} BODY[]<0> {{{}}}\r\n{raw})\r\n",
                                    index + 1,
                                    raw.len()
                                ));
                            }
                            (reply, dropped)
                        }
                    };
                    if dropped {
                        io.write_all(reply.as_bytes()).await?;
                        return Ok(());
                    }
                    reply
                }
                _ => panic!("unexpected synthetic IMAP command {command:?}"),
            };
            io.write_all(format!("{reply}{tag} OK done\r\n").as_bytes())
                .await?;
            line.clear();
        }
        Ok(())
    }

    pub fn snapshot(&self, folders: Folders) {
        *self.folders.lock().unwrap() = folders;
    }

    pub fn extend_inbox(&self, messages: Messages) {
        self.folders
            .lock()
            .unwrap()
            .get_mut("INBOX")
            .unwrap()
            .1
            .extend(messages);
    }
}

pub fn provider_env(app: &mut App) {
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.env("POSTROOM_PROVIDER_CA_FILE", ca_file().to_str().unwrap());
}

pub async fn start_sync(app: &App, user: &User, peer: &Peer) -> Process {
    let added = app
        .write(
            Method::POST,
            ACCOUNTS,
            Some(user),
            json!({"type":"mail","email":"reader@example.test","label":"Synthetic mailbox",
                "imap":{"host":HOST,"port":peer.port,"security":"starttls","username":"reader","password":PASSWORD},
                "folders":{"sent":"Sent"}}),
            200,
        )
        .await;
    assert_eq!(added["id"], 1);
    assert_eq!(added["imap"]["security"], "starttls");
    assert_eq!(added["folders"], json!({"sent":"Sent"}));
    for secret in ["password", "secret"] {
        assert!(added.get(secret).is_none());
    }
    let first: i64 = sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='sync_imap'")
        .fetch_one(&app.db(None).await)
        .await
        .unwrap();
    assert_eq!(first, 1);
    let mut worker = Process::spawn(
        app.command(["queue:work", "--concurrency", "2"]),
        app.path().join("imap-worker.log"),
    );
    worker.ready("Worker ready").await;
    eventually("initial provider sync", LIMIT, || async {
        let accounts = app.get(ACCOUNTS, Some(user), 200).await;
        let [account] = elements(&accounts) else {
            panic!("{accounts}")
        };
        (!account["lastSyncedAt"].is_null()).then(|| assert!(account["lastError"].is_null()))
    })
    .await;
    peer.assert_running();
    worker
}

async fn stop(mut worker: Process) {
    #[cfg(unix)]
    worker.terminate().await;
    #[cfg(not(unix))]
    worker.child.kill().await.unwrap();
}

pub async fn sync(app: &App, user: &User) -> i64 {
    let reply = app
        .write(
            Method::POST,
            "/api/accounts/1/sync",
            Some(user),
            json!({}),
            200,
        )
        .await;
    let [id] = elements(&reply["jobIds"]) else {
        panic!("{reply}")
    };
    id.as_i64().unwrap()
}

pub async fn complete(server: &SqlitePool, id: i64) -> i64 {
    eventually(&format!("IMAP job {id}"), LIMIT, || async {
        let (state, attempt): (String, i64) =
            sqlx::query_as("SELECT state,attempt FROM river_job WHERE id=?")
                .bind(id)
                .fetch_one(server)
                .await
                .unwrap();
        assert!(
            !matches!(state.as_str(), "cancelled" | "discarded"),
            "job {id} is {state}"
        );
        (state == "completed").then_some(attempt)
    })
    .await
}

async fn refused_transport(app: &App, owner: &User) {
    let refused = Arc::new(AtomicBool::new(false));
    let peer = Peer::tcp({
        let refused = refused.clone();
        move |stream| {
            let refused = refused.clone();
            async move {
                let mut stream = BufReader::new(stream);
                stream.write_all(b"* OK fixture ready\r\n").await.unwrap();
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let (tag, command) = line.trim_end().split_once(' ').unwrap();
                assert_eq!(command, "STARTTLS");
                stream
                    .write_all(format!("{tag} NO TLS not available\r\n").as_bytes())
                    .await
                    .unwrap();
                line.clear();
                assert_eq!(
                    stream.read_line(&mut line).await.unwrap(),
                    0,
                    "TLS refusal must never fall back to plaintext login"
                );
                refused.store(true, Ordering::SeqCst);
            }
        }
    })
    .await;
    app.write(Method::POST,ACCOUNTS,Some(owner),json!({"type":"mail","label":"Refused","email":"reader@example.test","imap":{"host":HOST,"port":peer.port,"security":"starttls","username":"reader","password":PASSWORD}}),400).await;
    eventually(
        "refused STARTTLS closes the connection",
        Duration::from_secs(5),
        || async { refused.load(Ordering::SeqCst).then_some(()) },
    )
    .await;
    assert_eq!(app.get(ACCOUNTS, Some(owner), 200).await, json!([]));

    let mut untrusted = App::new();
    untrusted.env("POSTROOM_PRIVATE_SERVERS", HOST);
    untrusted.start("--http-only").await;
    let actor = untrusted.register("untrusted").await;
    let refused = Arc::new(AtomicBool::new(false));
    let wrong_tls = Peer::tcp({
        let refused = refused.clone();
        let tls = tls_acceptor();
        move |stream| {
            let refused = refused.clone();
            let tls = tls.clone();
            async move {
                assert!(
                    tls.accept(stream).await.is_err(),
                    "untrusted fixture certificate accepted"
                );
                refused.store(true, Ordering::SeqCst);
            }
        }
    })
    .await;
    untrusted.write(Method::POST,ACCOUNTS,Some(&actor),json!({"type":"mail","label":"Refused","email":"reader@example.test","imap":{"host":HOST,"port":wrong_tls.port,"security":"tls","username":"reader","password":PASSWORD}}),400).await;
    eventually(
        "untrusted certificate refused",
        Duration::from_secs(5),
        || async { refused.load(Ordering::SeqCst).then_some(()) },
    )
    .await;
    assert_eq!(untrusted.get(ACCOUNTS, Some(&actor), 200).await, json!([]));
}

#[tokio::test]
async fn imap_starttls_setup_sync_mime_search_and_account_locking() {
    let (peer, _state) = Imap::starttls().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.get(ACCOUNTS, None, 401).await;
    refused_transport(&app, &owner).await;
    let worker = start_sync(&app, &owner, &peer).await;
    let db = app.db(Some(&owner)).await;
    let sealed: Vec<u8> = sqlx::query_scalar("SELECT secret FROM accounts WHERE id=1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(
        !sealed
            .windows(PASSWORD.len())
            .any(|bytes| bytes == PASSWORD.as_bytes())
    );
    let cached: Vec<(i64, Vec<u8>)> = sqlx::query_as("SELECT message_id,raw FROM message_sources")
        .fetch_all(&db)
        .await
        .unwrap();
    assert!(cached == [(1, RAW.as_bytes().to_vec())]);
    let saved = app.get(ACCOUNTS, Some(&owner), 200).await;
    let [account] = elements(&saved) else {
        panic!("{saved}")
    };
    assert_eq!(account["imap"]["username"], "reader");
    for key in ["password", "secret", "credentials"] {
        assert!(account.get(key).is_none());
    }
    assert_eq!(app.get(ACCOUNTS, Some(&other), 200).await, json!([]));
    let row: (bool, bool, String, String, i64) = sqlx::query_as(
        "SELECT p.seen,p.flagged,p.keywords,a.filename,length(a.data) FROM placements p
         JOIN folders f ON f.id=p.folder_id JOIN attachments a ON a.message_id=p.message_id
         WHERE f.role='inbox' AND p.uid=99 AND p.uid_validity=42 AND a.part=0",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(
        row,
        (false, true, "[\"local\"]".into(), "léaf.bin".into(), 4)
    );
    let hits:Vec<i64>=sqlx::query_scalar("SELECT rowid FROM message_search WHERE message_search MATCH 'Useful AND sender:Sender AND recipients:reader'")
        .fetch_all(&db).await.unwrap();
    assert_eq!(hits, [1]);
    let tested = app
        .write(
            Method::POST,
            "/api/accounts/1/test",
            Some(&owner),
            json!({}),
            200,
        )
        .await;
    assert_eq!(tested["tested"], json!([1]));
    let route = format!("{ACCOUNTS}/1");
    response(app.mutation(Method::DELETE, &route, Some(&other)), 404).await;
    let change = json!({"type":"mail","label":"Renamed fixture mailbox","email":account["email"],"imap":account["imap"]});
    #[cfg(unix)]
    {
        use rustix::fs::{FlockOperation, flock};
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(app.path().join("users").join(&owner.id).join("imap-1.lock"))
            .unwrap();
        flock(&lock, FlockOperation::NonBlockingLockExclusive).unwrap();
        app.write(Method::PUT, &route, Some(&owner), change.clone(), 409)
            .await;
        response(app.mutation(Method::DELETE, &route, Some(&owner)), 409).await;
        assert_eq!(app.get(ACCOUNTS, Some(&owner), 200).await, saved);
    }
    let updated = app
        .write(Method::PUT, &route, Some(&owner), change.clone(), 200)
        .await;
    assert_eq!(updated["label"], change["label"]);
    stop(worker).await;
    assert_eq!(updated["generation"], 1);
    response(app.mutation(Method::DELETE, &route, Some(&owner)), 200).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM placements")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM messages WHERE orphaned_at IS NOT NULL")
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );
}

fn message(identity: &str, flags: &str) -> (String, String) {
    (RAW.replace("proof@example.test", identity), flags.into())
}

#[tokio::test]
async fn imap_arrivals_filter_replayed_remote_mail_and_share_viewed_idle() {
    let (peer, state) = Imap::starttls().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    let worker = start_sync(&app, &owner, &peer).await;
    let server = app.db(None).await;
    let db = app.db(Some(&owner)).await;
    let arrivals = || {
        sqlx::query_scalar::<_,i64>("SELECT p.uid FROM work w JOIN placements p ON w.target='message:'||p.message_id JOIN folders f ON f.id=p.folder_id WHERE w.kind='notify' AND f.path='INBOX' ORDER BY p.uid").fetch_all(&db)
    };
    let old = state.folders.lock().unwrap()["INBOX"].1.clone();
    let moved = message("moved@example.test", "");
    assert!(arrivals().await.unwrap().is_empty());
    state.snapshot(BTreeMap::from([
        ("INBOX".into(), (42, old.clone())),
        ("Archive".into(), (19, BTreeMap::from([(3, moved.clone())]))),
    ]));
    complete(&server, sync(&app, &owner).await).await;
    assert!(arrivals().await.unwrap().is_empty());
    let anonymous = (
        RAW.replace("Message-ID: <proof@example.test>\r\n", ""),
        String::new(),
    );
    let self_received = (
        format!(
            "Received: from sender.example.test by reader.example.test; Tue, 16 Jul 1996 23:00:00 +0000\r\n{}",
            message("postroom.self@example.test", "").0
        ),
        String::new(),
    );
    let mut expanded = old;
    expanded.extend([
        (100, moved.clone()),
        (101, (RAW.into(), String::new())),
        (102, message("already-read@example.test", r"\seen")),
        (103, message("deleted@example.test", r"\Deleted")),
        (104, message("draft@example.test", r"\Draft")),
        (105, message("postroom.fixture@example.test", "")),
        (106, anonymous.clone()),
        (107, message("first-arrival@example.test", "")),
        (108, self_received),
    ]);
    state.snapshot(BTreeMap::from([
        ("INBOX".into(), (42, expanded)),
        ("Archive".into(), (19, BTreeMap::new())),
    ]));
    state.drop_uid.store(106, Ordering::SeqCst);
    let (one, two) = tokio::join!(sync(&app, &owner), sync(&app, &owner));
    let mut attempts = Vec::new();
    for job in BTreeSet::from([one, two]) {
        attempts.push(complete(&server, job).await);
    }
    assert!(attempts.iter().max().unwrap() >= &2, "{attempts:?}");
    assert_eq!(
        arrivals().await.unwrap(),
        [102, 103, 104, 105, 106, 107, 108]
    );
    // Simulate delivery so a reused source cannot be mistaken for new notification work.
    sqlx::query("DELETE FROM work WHERE kind='notify'")
        .execute(&db)
        .await
        .unwrap();
    let history = message("rollover-history@example.test", "");
    state.snapshot(BTreeMap::from([(
        "INBOX".into(),
        (43, BTreeMap::from([(7, history)])),
    )]));
    complete(&server, sync(&app, &owner).await).await;
    assert!(arrivals().await.unwrap().is_empty());
    state.extend_inbox(BTreeMap::from([
        (8, anonymous),
        (9, moved),
        (10, message("post-rollover@example.test", "")),
    ]));
    complete(&server, sync(&app, &owner).await).await;
    assert_eq!(arrivals().await.unwrap(), [10]);
    state.snapshot(BTreeMap::from([("INBOX".into(), (44, BTreeMap::new()))]));
    complete(&server, sync(&app, &owner).await).await;
    assert!(arrivals().await.unwrap().is_empty());
    state.extend_inbox(BTreeMap::from([(
        1,
        message("first-after-empty@example.test", ""),
    )]));
    complete(&server, sync(&app, &owner).await).await;
    assert_eq!(arrivals().await.unwrap(), [1]);
    state
        .folders
        .lock()
        .unwrap()
        .insert("Archive".into(), (19, BTreeMap::new()));
    let last = sync(&app, &owner).await;
    complete(&server, last).await;
    state.enable_idle.store(true, Ordering::SeqCst);
    // These are the per-client leases written by the live service.
    for peer in ["first", "second"] {
        sqlx::query(
            "INSERT INTO folder_watches(peer,folder_id,expires_at)
            SELECT ?,id,unixepoch()+45 FROM folders WHERE account_id=1 AND path='Archive'",
        )
        .bind(peer)
        .execute(&db)
        .await
        .unwrap();
    }
    eventually(
        "viewed Archive enters IDLE",
        Duration::from_secs(10),
        || async { (state.idlers("Archive") == 1).then_some(()) },
    )
    .await;
    assert_eq!(
        state
            .idle_started
            .lock()
            .unwrap()
            .iter()
            .filter(|name| name.as_str() == "Archive")
            .count(),
        1
    );
    let interests: i64 =
        sqlx::query_scalar("SELECT count(*) FROM folder_watches WHERE expires_at>unixepoch()")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(interests, 2);
    eventually(
        "IDLE wakes the separate worker",
        Duration::from_secs(9),
        || async {
            let row: Option<i64> = sqlx::query_scalar(
                "SELECT job_id FROM job_runs WHERE job_id>? AND trigger='idle' LIMIT 1",
            )
            .bind(last)
            .fetch_optional(&server)
            .await
            .unwrap();
            row
        },
    )
    .await;
    sqlx::query("DELETE FROM folder_watches WHERE peer IN ('first','second')")
        .execute(&db)
        .await
        .unwrap();
    eventually(
        "viewed Archive disconnects",
        Duration::from_secs(10),
        || async { (state.idlers("Archive") == 0).then_some(()) },
    )
    .await;
    stop(worker).await;
}

#[tokio::test]
async fn imap_queues_work_once_for_each_new_source_and_each_new_inbox_arrival() {
    let (peer, state) = Imap::starttls().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    let worker = start_sync(&app, &owner, &peer).await;
    let db = app.db(Some(&owner)).await;
    let server = app.db(None).await;
    let work = || {
        sqlx::query_as::<_, (String, i64)>(
            "SELECT kind,count(*) FROM work GROUP BY kind ORDER BY kind",
        )
        .fetch_all(&db)
    };
    assert_eq!(
        work().await.unwrap(),
        [
            ("classify".into(), 1),
            ("embed".into(), 1),
            ("highlight".into(), 1)
        ]
    );
    state.extend_inbox(BTreeMap::from([
        (100, (RAW.into(), String::new())),
        (
            101,
            (
                RAW.replace("Synthetic proof", "Distinct source"),
                r"$Junk \Answered \Draft \Deleted".into(),
            ),
        ),
    ]));
    complete(&server, sync(&app, &owner).await).await;
    complete(&server, sync(&app, &owner).await).await;
    assert_eq!(
        work().await.unwrap(),
        [
            ("classify".into(), 2),
            ("embed".into(), 2),
            ("highlight".into(), 2),
            ("notify".into(), 1)
        ]
    );
    let counts:(i64,i64,i64)=sqlx::query_as("SELECT count(*),count(DISTINCT message_id),sum(junk AND answered AND draft AND deleted) FROM placements").fetch_one(&db).await.unwrap();
    assert_eq!(counts, (3, 2, 1));
    stop(worker).await;
}

#[tokio::test]
async fn imap_sync_run_telemetry_follows_the_latest_claim() {
    let (peer, state) = Imap::starttls().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let worker = start_sync(&app, &owner, &peer).await;
    let server = app.db(None).await;
    app.write(
        Method::POST,
        "/api/accounts/1/sync",
        Some(&other),
        json!({}),
        404,
    )
    .await;
    state.extend_inbox(BTreeMap::from([(100, message("retry@example.test", ""))]));
    state.drop_uid.store(100, Ordering::SeqCst);
    let retry = sync(&app, &owner).await;
    assert_eq!(complete(&server, retry).await, 2);
    let row:(i64,i64,i64,i64,String,String,i64,i64,i64,i64)=sqlx::query_as(
        "SELECT r.user_id,r.account_id,r.attempt,r.claimed_at=j.attempted_at,r.outcome,r.trigger,
           r.folders_discovered,r.folders_synced,r.messages_remote,r.messages_imported
         FROM job_runs r JOIN river_job j ON r.job_id=j.id WHERE r.job_id=? AND r.finished_at IS NOT NULL")
        .bind(retry).fetch_one(&server).await.unwrap();
    assert_eq!(
        row,
        (
            owner.id.parse().unwrap(),
            1,
            2,
            1,
            "succeeded".into(),
            "requested".into(),
            1,
            1,
            2,
            1
        )
    );
    stop(worker).await;
}
