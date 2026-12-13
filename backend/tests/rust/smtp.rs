use std::{
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::Notify,
    time::timeout,
};

use crate::{
    imap_fixture::{ImapState, LOGIN as IMAP_USER, PASSWORD as IMAP_PASSWORD},
    imap_http::ACCOUNTS,
    provider::{Peer, ca_file},
    support::{App, User},
};

fn account_contract(spec: &Value) {
    let paths = &spec["paths"];
    let post = &paths[ACCOUNTS]["post"];
    assert_eq!(post["security"], json!([{"session":[]}]));
    assert_eq!(post["requestBody"]["required"], true);
    let schemas = &spec["components"]["schemas"];
    assert_eq!(
        schemas["Login"]["properties"]["password"]["writeOnly"],
        true
    );
    assert!(
        schemas["MailEndpoint"]["properties"]
            .get("password")
            .is_none()
    );
    assert!(schemas["AccountView"]["properties"]["smtp"].is_object());
    assert!(paths.get("/api/settings/mail/accounts/{id}/smtp").is_none());
}

async fn empty_accounts(app: &App, user: &User, db: &SqlitePool, server: &SqlitePool) {
    assert_eq!(app.get(ACCOUNTS, Some(user), 200).await, json!([]));
    assert!(
        sqlx::query("SELECT id FROM accounts WHERE smtp_secret IS NOT NULL")
            .fetch_all(db)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        sqlx::query("SELECT id FROM river_job WHERE kind='sync_imap'")
            .fetch_all(server)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn one_step_mail_account_setup_is_atomic_and_tenant_scoped() {
    let (imap, state) = ImapState::fixture(false).await;
    let (smtp, selected) = Smtp::start().await;
    let (alternate, second) = Smtp::start().await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", "127.0.0.1,localhost");
    app.env("POSTROOM_PROVIDER_CA_FILE", ca_file().to_str().unwrap());
    app.start("--http-only").await;
    account_contract(&app.get("/openapi.json", None, 200).await);
    let (owner, other) = app.users().await;
    app.get(ACCOUNTS, Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    let server = app.db(None).await;
    let create = |body, status| app.write(Method::POST, ACCOUNTS, Some(&owner), body, status);
    let mut input = json!({"type":"mail","label":"Test","email":"owner@example.test",
        "imap":{"host":"127.0.0.1","port":imap.port,"security":"tls","username":IMAP_USER,"password":IMAP_PASSWORD},
        "smtp":{"host":" LOCALHOST. ","security":"tls","port":smtp.port,"username":"replacement"}});
    empty_accounts(&app, &owner, &db, &server).await;
    create(input.clone(), 400).await;
    assert_eq!(state.connections.load(Ordering::SeqCst), 0);
    assert!(selected.attempts.lock().unwrap().is_empty());
    empty_accounts(&app, &owner, &db, &server).await;
    input["smtp"]["password"] = json!(REPLACEMENT);
    selected.reject.store(true, Ordering::SeqCst);
    assert_eq!(
        create(input.clone(), 400).await,
        json!({"message":"Could not verify the SMTP server or credentials."})
    );
    assert_eq!(state.connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        *selected.attempts.lock().unwrap(),
        [plain("replacement", REPLACEMENT)]
    );
    empty_accounts(&app, &owner, &db, &server).await;
    selected.reject.store(false, Ordering::SeqCst);
    sqlx::query(
        "CREATE TRIGGER reject_smtp_insert BEFORE UPDATE OF smtp_secret ON accounts
        BEGIN SELECT RAISE(ABORT,'synthetic SMTP insert failure'); END",
    )
    .execute(&db)
    .await
    .unwrap();
    create(input.clone(), 500).await;
    empty_accounts(&app, &owner, &db, &server).await;
    sqlx::query("DROP TRIGGER reject_smtp_insert")
        .execute(&db)
        .await
        .unwrap();
    let mut competing = input.clone();
    competing["smtp"]["port"] = json!(alternate.port);
    let pause = second.pause();
    let (loser, account) = tokio::join!(create(competing, 409), async {
        timeout(Duration::from_secs(5), pause.entered.notified())
            .await
            .unwrap();
        empty_accounts(&app, &owner, &db, &server).await;
        let account = create(input, 200).await;
        assert_eq!(
            *second.attempts.lock().unwrap(),
            [plain("replacement", REPLACEMENT)]
        );
        pause.release.notify_one();
        account
    });
    assert_eq!(
        loser,
        json!({"message":"That login is already configured."})
    );
    let id = account["id"].as_i64().unwrap();
    assert_eq!(app.get(ACCOUNTS, Some(&owner), 200).await[0], account);
    assert_eq!(app.get(ACCOUNTS, Some(&other), 200).await, json!([]));
    assert_eq!(account["imap"]["username"], IMAP_USER);
    assert_eq!(account["imap"]["host"], "127.0.0.1");
    assert!(!account.to_string().contains(REPLACEMENT));
    assert!(account["smtp"].get("password").is_none());
    assert!(account["imap"].get("password").is_none());
    let jobs:Vec<i64>=sqlx::query_scalar("SELECT json_extract(args,'$.service_id') FROM river_job WHERE kind='sync_imap' ORDER BY id")
        .fetch_all(&server).await.unwrap();
    assert_eq!(jobs, [id]);
    let linked: (i64, i64, Vec<u8>, Vec<u8>) =
        sqlx::query_as("SELECT generation,smtp_port,secret,smtp_secret FROM accounts WHERE id=?")
            .bind(id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!((linked.0, linked.1), (1, i64::from(smtp.port)));
    assert!(linked.2 != IMAP_PASSWORD.as_bytes() && linked.3 != REPLACEMENT.as_bytes());
    assert_ne!(linked.2, linked.3);
    let route = format!("{ACCOUNTS}/{id}/test");
    app.write(Method::POST, &route, Some(&other), json!({}), 404)
        .await;
    let check = app
        .write(Method::POST, &route, Some(&owner), json!({}), 200)
        .await;
    assert_eq!(check["tested"], json!([id]));
    assert_eq!(selected.attempts.lock().unwrap().len(), 4);
    assert!(selected.submitted.lock().unwrap().is_empty());
}

const PATH: &str = "/api/accounts/1";
const PASSWORD: &str = "disposable-smtp-password";
const REPLACEMENT: &str = "disposable-smtp-password-replacement";

#[derive(Default)]
struct Pause {
    entered: Notify,
    release: Notify,
}

#[derive(Default)]
pub(crate) struct Smtp {
    attempts: Mutex<Vec<Vec<u8>>>,
    pub(crate) submitted: Mutex<Vec<Vec<u8>>>,
    connections: AtomicUsize,
    pause: Mutex<Option<Arc<Pause>>>,
    reject: AtomicBool,
}

fn plain(user: &str, password: &str) -> Vec<u8> {
    format!("\0{user}\0{password}").into_bytes()
}

impl Smtp {
    pub(crate) async fn start() -> (Peer, Arc<Self>) {
        let state = Arc::new(Self::default());
        let peer = Peer::tls({
            let state = state.clone();
            move |stream| {
                let state = state.clone();
                async move {
                    if let Err(error) = state.respond(stream).await {
                        assert!(matches!(
                            error.kind(),
                            io::ErrorKind::BrokenPipe
                                | io::ErrorKind::ConnectionReset
                                | io::ErrorKind::UnexpectedEof
                        ));
                    }
                }
            }
        })
        .await;
        (peer, state)
    }

    fn pause(&self) -> Arc<Pause> {
        let pause = Arc::new(Pause::default());
        assert!(self.pause.lock().unwrap().replace(pause.clone()).is_none());
        pause
    }

    async fn respond(&self, stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
        self.connections.fetch_add(1, Ordering::SeqCst);
        let mut io = BufReader::new(stream);
        io.write_all(b"220 fixture ready\r\n").await?;
        let mut line = Vec::new();
        while io.read_until(b'\n', &mut line).await? != 0 {
            let reply = match &line[..] {
                b"EHLO postroom.local\r\n" => "250-fixture\r\n250 AUTH PLAIN\r\n",
                b"MAIL FROM:<owner@example.test>\r\n" | b"RCPT TO:<recipient@example.test>\r\n" => {
                    "250 accepted\r\n"
                }
                b"DATA\r\n" => {
                    io.write_all(b"354 end with a dot\r\n").await?;
                    let mut data = Vec::new();
                    loop {
                        let mut part = Vec::new();
                        assert_ne!(io.read_until(b'\n', &mut part).await?, 0);
                        if part == b".\r\n" {
                            break;
                        }
                        data.extend(part);
                    }
                    self.submitted.lock().unwrap().push(data);
                    "250 submitted\r\n"
                }
                b"QUIT\r\n" => {
                    io.write_all(b"221 bye\r\n").await?;
                    return Ok(());
                }
                line if line.starts_with(b"AUTH PLAIN ") => {
                    let encoded = std::str::from_utf8(line)
                        .unwrap()
                        .split_whitespace()
                        .nth(2)
                        .unwrap();
                    let credentials = STANDARD.decode(encoded).unwrap();
                    let valid = credentials == plain("reader", PASSWORD)
                        || credentials == plain("replacement", REPLACEMENT)
                        || credentials == plain("reader", crate::imap_http::PASSWORD);
                    self.attempts.lock().unwrap().push(credentials);
                    let pause = self.pause.lock().unwrap().take();
                    if let Some(pause) = pause {
                        pause.entered.notify_one();
                        timeout(Duration::from_secs(8), pause.release.notified())
                            .await
                            .expect("release SMTP verification");
                    }
                    if valid && !self.reject.load(Ordering::SeqCst) {
                        "235 authenticated\r\n"
                    } else {
                        "535 synthetic SMTP provider detail\r\n"
                    }
                }
                _ => panic!("unexpected synthetic SMTP command"),
            };
            io.write_all(reply.as_bytes()).await?;
            line.clear();
        }
        Ok(())
    }
}

fn settings(port: u16, username: &str) -> Value {
    json!({"host":"localhost","port":port,"security":"tls","username":username})
}

async fn setup() -> (App, User, SqlitePool, Peer, Arc<Smtp>) {
    let (peer, state) = Smtp::start().await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", "localhost,127.0.0.1");
    app.env("POSTROOM_PROVIDER_CA_FILE", ca_file().to_str().unwrap());
    app.start("--http-only").await;
    let user = app.register("smtp-settings").await;
    app.get(ACCOUNTS, Some(&user), 200).await;
    let db = app.db(Some(&user)).await;
    sqlx::query("INSERT INTO accounts(id,type,label,email,host,port,security,username,secret)
        VALUES(1,'mail','Fixture','smtp-settings@example.test','127.0.0.1',993,'tls','imap-user',X'00')")
        .execute(&db).await.unwrap();
    (app, user, db, peer, state)
}

async fn update(app: &App, user: &User, body: Value, status: u16) -> Value {
    let input = json!({"type":"mail","label":"Fixture","email":"smtp-settings@example.test",
        "imap":{"host":"127.0.0.1","port":993,"security":"tls","username":"imap-user"},"smtp":body});
    app.write(Method::PUT, PATH, Some(user), input, status)
        .await
}

async fn stored(db: &SqlitePool) -> Option<(i64, String, i64, String, String, Vec<u8>)> {
    sqlx::query_as("SELECT generation,smtp_host,smtp_port,smtp_security,smtp_username,smtp_secret FROM accounts WHERE id=1 AND smtp_secret IS NOT NULL")
        .fetch_optional(db).await.unwrap()
}

#[tokio::test]
async fn smtp_password_reuse_is_bound_to_verified_endpoint() {
    let (app, user, db, peer, state) = setup().await;
    let endpoint = settings(peer.port, "reader");
    update(&app, &user, endpoint.clone(), 400).await;
    assert_eq!(state.connections.load(Ordering::SeqCst), 0);
    assert!(stored(&db).await.is_none());
    let mut body = endpoint.clone();
    body["password"] = json!(PASSWORD);
    let saved = update(&app, &user, body, 200).await;
    assert_eq!(saved["smtp"], endpoint);
    assert_eq!(saved["generation"], 2);
    let mut normalized = endpoint.clone();
    normalized["host"] = json!(" LOCALHOST. ");
    let reused = update(&app, &user, normalized, 200).await;
    assert_eq!(reused["generation"], 2);
    assert_eq!(reused["smtp"], endpoint);
    let before = stored(&db).await;
    let (other, redirected) = Smtp::start().await;
    for (field, change) in [
        ("host", json!("127.0.0.1")),
        ("port", json!(other.port)),
        ("security", json!("starttls")),
        ("username", json!("replacement")),
        ("password", json!("")),
    ] {
        let mut changed = endpoint.clone();
        changed[field] = change;
        update(&app, &user, changed, 400).await;
    }
    assert_eq!(redirected.connections.load(Ordering::SeqCst), 0);
    assert_eq!(state.connections.load(Ordering::SeqCst), 1);
    let mut wrong = endpoint.clone();
    wrong["password"] = json!("wrong");
    assert_eq!(
        update(&app, &user, wrong, 400).await,
        json!({"message":"Could not verify the SMTP server or credentials."})
    );
    assert!(stored(&db).await == before);
    assert_eq!(
        app.get(ACCOUNTS, Some(&user), 200).await[0]["smtp"],
        endpoint
    );
    let disabled = update(&app, &user, Value::Null, 200).await;
    assert!(disabled["smtp"].is_null());
    assert_eq!(disabled["generation"], 3);
    assert!(stored(&db).await.is_none());
    assert!(state.submitted.lock().unwrap().is_empty());
}

#[tokio::test]
async fn smtp_verification_fences_concurrent_endpoint_and_imap_changes() {
    let (app, user, db, peer, state) = setup().await;
    let mut initial = settings(peer.port, "reader");
    initial["password"] = json!(PASSWORD);
    let mut replacement = settings(peer.port, "replacement");
    replacement["password"] = json!(REPLACEMENT);
    let pause = state.pause();
    let (stale, winner) = tokio::join!(update(&app, &user, initial.clone(), 409), async {
        timeout(Duration::from_secs(5), pause.entered.notified())
            .await
            .unwrap();
        let winner = update(&app, &user, replacement, 200).await;
        pause.release.notify_one();
        winner
    });
    assert_eq!(stale["message"], "Account changed during verification.");
    assert_eq!(winner["smtp"], settings(peer.port, "replacement"));
    let pause = state.pause();
    let (_, before) = tokio::join!(update(&app, &user, initial, 409), async {
        timeout(Duration::from_secs(5), pause.entered.notified())
            .await
            .unwrap();
        sqlx::query(
            "UPDATE accounts SET generation=generation+1,username='new-imap-user' WHERE id=1",
        )
        .execute(&db)
        .await
        .unwrap();
        let before = stored(&db).await;
        pause.release.notify_one();
        before
    });
    assert!(stored(&db).await == before);
    assert!(state.submitted.lock().unwrap().is_empty());
}
