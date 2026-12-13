//! Logs never carry what a provider answered, a password or a message's content. Each fixture
//! provider answers with planted secrets; the server's and the worker's output is checked for them
//! at the default level and at `RUST_LOG=debug`.

use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use reqwest::{Method, header::HeaderValue};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

use crate::{
    ai::seed,
    imap_http::provider_env,
    provider::Peer,
    support::{App, Process, User, eventually, fixture_secrets, response, string},
};

/// What each fixture provider quotes in its error answers.
const MARKER: &str = "planted-provider-detail-5c2e";
/// The mail and SMTP password of the fixture account.
const PASSWORD: &str = "planted-account-password-91d4";
/// The body of the message sent, and of the messages embedded.
const BODY: &str = "planted message body 0b7a";
/// An address the providers quote and the message is sent to.
const RECIPIENT: &str = "planted-recipient@example.test";
const SECRETS: [&str; 4] = [MARKER, PASSWORD, BODY, RECIPIENT];
/// The default level (an empty `RUST_LOG`), and the debug level.
const LEVELS: [&str; 2] = ["", "debug"];
const LIMIT: Duration = Duration::from_secs(20);

fn assert_redacted(name: &str, log: &str) {
    for secret in SECRETS {
        let leaked: Vec<_> = log.lines().filter(|line| line.contains(secret)).collect();
        assert!(
            leaked.is_empty(),
            "{name} logged the planted {secret:?}: {leaked:#?}"
        );
    }
}

fn server_log(app: &App) -> String {
    std::fs::read_to_string(app.path().join("test-server.log")).unwrap()
}

/// The server, with `level` as `RUST_LOG`, the fixture providers trusted and one user.
async fn start(level: &str, configure: impl FnOnce(&mut App)) -> (App, User) {
    let mut app = App::new();
    app.env("RUST_LOG", level);
    provider_env(&mut app);
    configure(&mut app);
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    app.get("/api/accounts", Some(&owner), 200).await;
    (app, owner)
}

async fn worker(app: &App) -> Process {
    let mut process = Process::spawn(
        app.command(["queue:work", "--concurrency", "1"]),
        app.path().join("redaction-worker.log"),
    );
    process.ready("Worker ready").await;
    process
}

async fn stop(mut worker: Process) -> String {
    #[cfg(unix)]
    worker.terminate().await;
    #[cfg(not(unix))]
    worker.child.kill().await.unwrap();
    worker.log()
}

/// A mail account on the fixture IMAP server, and on the fixture SMTP server when one is given.
async fn mail_account(app: &App, owner: &User, imap: &Peer, smtp: Option<&Peer>) {
    let user = owner.id.parse().unwrap();
    let seal = |scope| fixture_secrets::seal(app.path(), user, scope, PASSWORD.as_bytes()).unwrap();
    let db = app.db(Some(owner)).await;
    sqlx::query(
        "INSERT INTO accounts(id,type,label,email,host,port,security,username,secret,next_sync_at)
         VALUES(1,'mail','fixture','owner@example.test','127.0.0.1',?,'tls','reader',?,unixepoch()+86400)",
    )
    .bind(imap.port)
    .bind(seal("account:1"))
    .execute(&db)
    .await
    .unwrap();
    if let Some(smtp) = smtp {
        sqlx::query(
            "UPDATE accounts SET smtp_host='127.0.0.1',smtp_port=?,smtp_security='tls',
             smtp_username='reader',smtp_secret=? WHERE id=1",
        )
        .bind(smtp.port)
        .bind(seal("account-smtp:1"))
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity)
             VALUES(1,1,'Sent','Sent',1,'sent',7)",
        )
        .execute(&db)
        .await
        .unwrap();
    }
}

/// An IMAP server that refuses every login, quoting the planted detail and address.
async fn refusing_imap() -> Peer {
    Peer::tls(|stream| async move {
        let _ = refuse_login(stream).await;
    })
    .await
}

async fn refuse_login(stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
    let mut io = BufReader::new(stream);
    io.write_all(b"* OK synthetic IMAP fixture\r\n").await?;
    let mut line = String::new();
    while io.read_line(&mut line).await? != 0 {
        let (tag, command) = line.trim_end().split_once(' ').unwrap_or(("*", ""));
        let reply = match command {
            "LOGOUT" => format!("* BYE closing\r\n{tag} OK done\r\n"),
            login if login.starts_with("LOGIN ") => {
                format!("{tag} NO [AUTHENTICATIONFAILED] {MARKER}: {RECIPIENT} may not sign in\r\n")
            }
            _ => format!("{tag} BAD {MARKER}\r\n"),
        };
        io.write_all(reply.as_bytes()).await?;
        line.clear();
    }
    Ok(())
}

/// An SMTP server that takes the login and the message, then refuses the message quoting the
/// planted detail and recipient.
async fn refusing_smtp() -> Peer {
    Peer::tls(|stream| async move {
        let _ = refuse_message(stream).await;
    })
    .await
}

async fn refuse_message(stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
    let mut io = BufReader::new(stream);
    io.write_all(b"220 synthetic SMTP fixture\r\n").await?;
    let mut line = String::new();
    while io.read_line(&mut line).await? != 0 {
        let reply = match line.trim_end() {
            "QUIT" => {
                io.write_all(b"221 closing\r\n").await?;
                return Ok(());
            }
            "DATA" => {
                io.write_all(b"354 end with a dot\r\n").await?;
                loop {
                    let mut data = String::new();
                    if io.read_line(&mut data).await? == 0 || data == ".\r\n" {
                        break;
                    }
                }
                format!("554 5.7.1 {MARKER}: refused for {RECIPIENT}: {BODY}\r\n")
            }
            ehlo if ehlo.starts_with("EHLO ") => "250-fixture\r\n250 AUTH PLAIN\r\n".into(),
            auth if auth.starts_with("AUTH PLAIN ") => "235 accepted\r\n".into(),
            envelope if envelope.starts_with("MAIL FROM:") || envelope.starts_with("RCPT TO:") => {
                "250 accepted\r\n".into()
            }
            _ => format!("500 {MARKER}\r\n"),
        };
        io.write_all(reply.as_bytes()).await?;
        line.clear();
    }
    Ok(())
}

/// An Ollama server whose answers fail, once `failing` is set, with an error quoting the
/// planted detail and message body.
async fn failing_model(failing: Arc<AtomicBool>) -> Peer {
    Peer::http(move |request| {
        let failing = failing.clone();
        async move {
            if failing.load(Ordering::SeqCst) {
                let error =
                    json!({"error": {"message": format!("{MARKER} could not embed {BODY}")}});
                return (StatusCode::INTERNAL_SERVER_ERROR, Json(error)).into_response();
            }
            model_reply(request.uri.path(), &request.body)
        }
    })
    .await
}

fn model_reply(path: &str, body: &[u8]) -> Response {
    match path {
        "/api/show" => Json(json!({"capabilities": ["embedding"]})).into_response(),
        "/api/embed" => {
            let payload: Value = serde_json::from_slice(body).unwrap();
            let count = payload["input"].as_array().map_or(0, Vec::len);
            let vectors = vec![[1; 32]; count];
            Json(json!({"embeddings": vectors, "prompt_eval_count": count})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The request ID of `response`, and the server's log lines that carry it.
fn request_lines(app: &App, response: &reqwest::Response) -> (String, Vec<String>) {
    let id = response
        .headers()
        .get("x-request-id")
        .map(HeaderValue::to_str)
        .expect("X-Request-Id")
        .unwrap()
        .to_owned();
    assert_eq!(id.len(), 16, "{id}");
    let lines = server_log(app)
        .lines()
        .filter(|line| line.contains(&format!("request_id={id}")))
        .map(str::to_owned)
        .collect();
    (id, lines)
}

#[tokio::test]
async fn imap_login_failures_log_a_category_with_the_job() {
    let imap = refusing_imap().await;
    for level in LEVELS {
        let (app, owner) = start(level, |_| {}).await;
        mail_account(&app, &owner, &imap, None).await;
        let test = response(
            app.mutation(Method::POST, "/api/accounts/1/test", Some(&owner))
                .json(&json!({})),
            400,
        )
        .await;
        let (_, lines) = request_lines(&app, &test);
        if level == "debug" {
            assert!(
                lines.iter().any(|line| line.contains("Request served")),
                "{lines:#?}"
            );
        }
        let queued = app
            .write(
                Method::POST,
                "/api/sync",
                Some(&owner),
                json!({"source": "mail"}),
                202,
            )
            .await;
        let job = queued["jobIds"][0].as_i64().unwrap();
        let process = worker(&app).await;
        eventually("the IMAP sync to fail", LIMIT, || async {
            process.log().contains("Job failed").then_some(())
        })
        .await;
        let log = stop(process).await;
        let job_span = format!("job{{job_id={job} kind=sync_imap attempt=1}}");
        for (message, category) in [
            (
                "IMAP sync failed",
                "IMAP connection or login failed: IMAP server rejected the login: IMAP server answered NO",
            ),
            ("Job failed", "IMAP synchronization did not finish"),
        ] {
            let line = log
                .lines()
                .find(|line| line.contains(message))
                .unwrap_or_else(|| panic!("{message}: {log}"));
            assert!(line.contains(&job_span), "{line}");
            assert!(line.contains(&format!("failure={category}")), "{line}");
        }
        assert_redacted("worker", &log);
        assert_redacted("server", &server_log(&app));
    }
}

#[tokio::test]
async fn smtp_rejections_log_a_fixed_reason_with_the_job() {
    let imap = refusing_imap().await;
    let smtp = refusing_smtp().await;
    for level in LEVELS {
        let (app, owner) = start(level, |_| {}).await;
        mail_account(&app, &owner, &imap, Some(&smtp)).await;
        app.write(
            Method::PATCH,
            "/api/configuration/mail/compose",
            Some(&owner),
            json!({"sendDelay": 0}),
            200,
        )
        .await;
        let draft = app
            .write(Method::POST, "/api/drafts", Some(&owner), json!({}), 200)
            .await;
        let path = format!("/api/drafts/{}", string(&draft["id"]));
        app.write(
            Method::PUT,
            &path,
            Some(&owner),
            json!({"revision": 1, "subject": "Synthetic subject", "text": BODY, "to": [RECIPIENT]}),
            200,
        )
        .await;
        app.write(
            Method::POST,
            &format!("{path}/send"),
            Some(&owner),
            json!({"revision": 2}),
            200,
        )
        .await;
        let process = worker(&app).await;
        let refused = eventually("the SMTP server to refuse the message", LIMIT, || async {
            let draft = app.get(&path, Some(&owner), 200).await;
            (draft["state"] == "draft").then_some(draft)
        })
        .await;
        assert_eq!(refused["error"], "The SMTP server rejected the message.");
        let log = stop(process).await;
        let rejected = log
            .lines()
            .find(|line| line.contains("Mail submission rejected"))
            .unwrap_or_else(|| panic!("{log}"));
        for part in [
            "kind=mail_outbox",
            "job_id=",
            "The SMTP server rejected the message.",
        ] {
            assert!(rejected.contains(part), "{part}: {rejected}");
        }
        assert_redacted("worker", &log);
        assert_redacted("server", &server_log(&app));
    }
}

#[tokio::test]
async fn ai_provider_failures_log_a_category_with_the_request_or_job() {
    let failing = Arc::new(AtomicBool::new(false));
    let model = failing_model(failing.clone()).await;
    for level in LEVELS {
        failing.store(false, Ordering::SeqCst);
        let (app, owner) = start(level, |app| {
            app.env("POSTROOM_OLLAMA_ORIGINS", model.origin());
        })
        .await;
        let db = app.db(Some(&owner)).await;
        seed(&db).await;
        sqlx::query("UPDATE messages SET text=?")
            .bind(BODY)
            .execute(&db)
            .await
            .unwrap();
        let mut settings = app
            .get("/api/configuration/ai/embeddings", Some(&owner), 200)
            .await;
        settings["enabled"] = json!(true);
        settings["baseUrl"] = json!(model.origin());
        settings["dimensions"] = json!(32);
        app.write(
            Method::PATCH,
            "/api/configuration/ai/embeddings",
            Some(&owner),
            settings,
            200,
        )
        .await;
        failing.store(true, Ordering::SeqCst);

        // A worker's embedding request.
        let process = worker(&app).await;
        eventually("the embedding request to fail", LIMIT, || async {
            process
                .log()
                .contains("Embedding request failed")
                .then_some(())
        })
        .await;
        let log = stop(process).await;
        let failed = log
            .lines()
            .find(|line| line.contains("Embedding request failed"))
            .unwrap();
        for part in [
            "kind=search_embed",
            "job_id=",
            "AI provider returned HTTP 500",
        ] {
            assert!(failed.contains(part), "{part}: {failed}");
        }
        assert_redacted("worker", &log);

        // An HTTP request that the provider fails: the owner reads the provider's answer, the log
        // only its category under the request's ID.
        let tested = response(
            app.mutation(
                Method::PATCH,
                "/api/configuration/ai/embeddings",
                Some(&owner),
            )
            .json(&json!({"queryPrefix": "synthetic: "})),
            502,
        )
        .await;
        let (id, lines) = request_lines(&app, &tested);
        let line = lines
            .iter()
            .find(|line| line.contains("Request failed"))
            .unwrap_or_else(|| panic!("no failure line for request {id}: {lines:#?}"));
        for part in [
            "Request failed",
            "status=502",
            "route=/api/configuration/ai/embeddings",
            "AI provider returned HTTP 500",
        ] {
            assert!(line.contains(part), "{part}: {line}");
        }
        assert!(tested.text().await.unwrap().contains(MARKER));

        // A request that fails inside the server: the database error quotes stored text.
        sqlx::raw_sql(
            "CREATE TRIGGER refuse_tags BEFORE INSERT ON tags
             BEGIN SELECT RAISE(ABORT, 'planted-provider-detail-5c2e'); END;",
        )
        .execute(&db)
        .await
        .unwrap();
        let failed = response(
            app.mutation(Method::POST, "/api/tags", Some(&owner))
                .json(&json!({"name": "Synthetic", "color": "sky"})),
            500,
        )
        .await;
        let (id, lines) = request_lines(&app, &failed);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("Request failed") && line.contains("status=500")),
            "request {id}: {lines:#?}"
        );
        assert!(!failed.text().await.unwrap().contains(MARKER));
        assert_redacted("server", &server_log(&app));
    }
}
