use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Json,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::time::timeout;

use crate::{
    ai::{seed, wait_for, worker},
    imap_fixture::ListPause,
    provider::{HttpRequest, Peer},
    support::{App, User, eventually, string},
};

const SETTING: &str = "/api/configuration/ai/highlights";
const USAGE: &str = "/api/ai/usage";
const TAGGING: &str = "/api/configuration/ai/tagging";
const BODY: &str = "Title: Fixture planning\nStart: 2026-12-10T13:30:00Z\nLocation: Meeting room";
const MODEL: &str = "fixture-selection";
const DA_SUBJECT: &str = "Vi har gemt en plads til jer";
const DA_TEXT: &str = "Kære gæster, Rosenhaven bekræfter jeres bord til 2 personer torsdag den 10. december 2026 kl. 18.30.\nI finder os ved Søerne.";
const TIMEOUT: Duration = Duration::from_secs(18);

struct HighlightModel {
    requests: Mutex<Vec<(String, Value, Option<String>)>>,
    reply: Mutex<String>,
    text: Mutex<BTreeMap<String, Value>>,
    fail: AtomicBool,
    pause: Mutex<Option<Arc<ListPause>>>,
}

impl HighlightModel {
    async fn start() -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            requests: Mutex::default(),
            reply: Mutex::new(json!({"candidateIds":[0,1,2]}).to_string()),
            text: Mutex::default(),
            fail: AtomicBool::new(false),
            pause: Mutex::default(),
        });
        let peer = Peer::http({
            let state = state.clone();
            move |request| {
                let state = state.clone();
                async move { state.reply(request).await }
            }
        })
        .await;
        (peer, state)
    }

    fn select(&self, reply: Value) {
        *self.reply.lock().unwrap() = reply.to_string();
    }

    fn requests(&self, path: &str) -> Vec<Value> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(route, _, _)| route == path)
            .map(|(_, value, _)| value.clone())
            .collect()
    }

    fn pause(&self) -> Arc<ListPause> {
        let pause = Arc::new(ListPause::default());
        assert!(self.pause.lock().unwrap().replace(pause.clone()).is_none());
        pause
    }

    async fn reply(&self, request: HttpRequest) -> Response {
        let path = request.uri.path();
        if path == "/v1/models" && request.method == Method::GET {
            return Json(json!({"data":[{"id":MODEL}]})).into_response();
        }
        let payload: Value = serde_json::from_slice(&request.body).unwrap();
        let auth = request
            .headers
            .get(header::AUTHORIZATION)
            .map(|value| value.to_str().unwrap().to_owned());
        self.requests
            .lock()
            .unwrap()
            .push((path.to_owned(), payload.clone(), auth));
        if path == "/api/show" {
            return Json(json!({"capabilities":["completion"]})).into_response();
        }
        assert!(matches!(path, "/api/chat" | "/v1/chat/completions"));
        let pause = self.pause.lock().unwrap().take();
        if let Some(pause) = pause {
            pause.entered.notify_one();
            timeout(Duration::from_secs(10), pause.release.notified())
                .await
                .expect("release highlight model");
        }
        if self.fail.load(Ordering::SeqCst) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        let input: Value =
            serde_json::from_str(string(&payload["messages"][1]["content"])).unwrap();
        let reply = input["subject"]
            .as_str()
            .and_then(|subject| self.text.lock().unwrap().get(subject).map(Value::to_string))
            .unwrap_or_else(|| self.reply.lock().unwrap().clone());
        let output = json!({"message":{"content":reply}});
        Json(if path == "/api/chat" {
            json!({"message":output["message"],"prompt_eval_count":11,"eval_count":5})
        } else {
            json!({"choices":[output],"usage":{"prompt_tokens":7,"completion_tokens":3,"cost":0.5}})
        })
        .into_response()
    }
}

pub async fn schedule(app: &App) {
    let cron = app.run(&["cron:run", "--once"]).await;
    assert!(
        cron.status.success(),
        "{}",
        String::from_utf8_lossy(&cron.stderr)
    );
}

async fn provider(app: &App, user: &User, endpoint: &str, remote_token: Option<&str>) {
    let mut settings = app.get(TAGGING, Some(user), 200).await.clone();
    if let Some(token) = remote_token {
        app.write(
            Method::PATCH,
            "/api/configuration/ai/provider",
            Some(user),
            json!({"baseUrl":format!("{endpoint}/v1"),"key":token}),
            200,
        )
        .await;
        settings["provider"] = json!("openai");
    } else {
        settings["provider"] = json!("ollama");
        settings["baseUrl"] = json!(endpoint);
    }
    settings["model"] = json!(MODEL);
    app.write(Method::PATCH, TAGGING, Some(user), settings, 200)
        .await;
}

fn danish_reply() -> Value {
    json!({"highlight":{"kind":"reservation","reservationType":{"value":"restaurant","quote":"jeres bord"},
        "name":"Rosenhaven","start":{"value":"2026-12-10T18:30","quote":"den 10. december 2026 kl. 18.30"},
        "location":"Søerne","partySize":{"value":2,"quote":"til 2 personer"},"status":{"value":"confirmed","quote":"bekræfter"}}})
}

fn text_request(request: &Value) -> Value {
    assert_eq!(request["model"], MODEL);
    assert_eq!(request["stream"], false);
    assert_eq!(request["response_format"], json!({"type":"json_object"}));
    assert!(request["max_completion_tokens"].as_i64().unwrap() <= 1100);
    let body: Value = serde_json::from_str(string(&request["messages"][1]["content"])).unwrap();
    assert_eq!(
        crate::openapi::names(&body),
        ["subject", "text"].into_iter().collect()
    );
    assert!(string(&body["subject"]).len() + string(&body["text"]).len() <= 6000);
    body
}

async fn setup(remote: bool) -> (App, Peer, Arc<HighlightModel>, User, SqlitePool) {
    let (peer, model) = HighlightModel::start().await;
    let mut app = App::new();
    app.env("POSTROOM_OLLAMA_ORIGINS", peer.origin());
    app.start("--http-only").await;
    app.get(SETTING, None, 401).await;
    let user = app.register("highlights").await;
    assert_eq!(app.get(SETTING, Some(&user), 200).await["enabled"], false);
    provider(
        &app,
        &user,
        &peer.origin(),
        remote.then_some("synthetic-loopback-token"),
    )
    .await;
    let db = app.db(Some(&user)).await;
    seed(&db).await;
    sqlx::query("UPDATE messages SET subject='Event confirmation',text=?")
        .bind(BODY)
        .execute(&db)
        .await
        .unwrap();
    sqlx::raw_sql(
        "INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
        VALUES(1,1,'fixture.pdf','application/pdf',0,X'00');
        INSERT INTO tags(name,color) VALUES('Health','teal');
        INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(2,1,'manual','accepted');
        UPDATE placements SET junk=1 WHERE message_id=3;
        UPDATE placements SET folder_id=2 WHERE message_id=4;",
    )
    .execute(&db)
    .await
    .unwrap();
    (app, peer, model, user, db)
}

async fn consent(app: &App, user: &User, mode: &str) {
    let saved = app
        .write(
            Method::PATCH,
            SETTING,
            Some(user),
            json!({"enabled":true,"mode":mode}),
            200,
        )
        .await;
    assert_eq!(saved["mode"], mode);
}

#[tokio::test]
async fn candidate_metadata_is_private_and_local_facts_survive_provider_changes() {
    let (app, _peer, model, user, db) = setup(false).await;
    let mut process = worker(&app).await;
    consent(&app, &user, "candidate_metadata").await;
    wait_for(&db, "highlight").await;
    let chats = model.requests("/api/chat");
    assert_eq!(chats.len(), 1);
    let prompt = string(&chats[0]["messages"][1]["content"]);
    assert_eq!(
        serde_json::from_str::<Value>(prompt).unwrap(),
        json!([
        {"id":0,"kind":"event","field":"title","line":1},
        {"id":1,"kind":"event","field":"start","line":2},
        {"id":2,"kind":"event","field":"location","line":3}])
    );
    let (local,pick):(String,String)=sqlx::query_as("SELECT json_extract(facts,'$[0].kind'),json_extract(model_facts,'$[0].kind') FROM highlights WHERE message_id=1").fetch_one(&db).await.unwrap();
    assert_eq!((local, pick), ("documents".into(), "event".into()));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM highlights WHERE message_id IN (3,4,5,6)"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        0
    );
    assert_eq!(
        app.get(USAGE, Some(&user), 200).await[0]["purpose"],
        "extract"
    );
    app.write(
        Method::PATCH,
        TAGGING,
        Some(&user),
        json!({"model":"replacement"}),
        200,
    )
    .await;
    assert_eq!(app.get(SETTING, Some(&user), 200).await["enabled"], false);
    process.terminate().await;
}

#[tokio::test]
async fn text_highlights_are_grounded_and_respect_the_daily_quota() {
    let (app, _peer, model, user, db) = setup(true).await;
    model.select(danish_reply());
    sqlx::query("UPDATE messages SET subject=?,text=? WHERE id=1")
        .bind(DA_SUBJECT)
        .bind(format!("{DA_TEXT}\nhttps://example.test/hidden"))
        .execute(&db)
        .await
        .unwrap();
    let mut process = worker(&app).await;
    consent(&app, &user, "message_text").await;
    wait_for(&db, "highlight").await;
    let chats = model.requests("/v1/chat/completions");
    assert_eq!(chats.len(), 1);
    let body = text_request(&chats[0]);
    assert!(!body.to_string().contains("hidden"));
    let auth = model
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|row| row.0 == "/v1/chat/completions")
        .unwrap()
        .2
        .clone();
    assert!(auth.as_deref() == Some("Bearer synthetic-loopback-token"));
    assert!(!chats[0].to_string().contains("synthetic-loopback-token"));
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT json_extract(model_facts,'$[0].kind') FROM highlights WHERE message_id=1"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        "reservation"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT value FROM configuration WHERE key='ai.highlights.textRequests'"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        "1"
    );
    sqlx::query("UPDATE configuration SET value='100' WHERE key='ai.highlights.textRequests'")
        .execute(&db)
        .await
        .unwrap();
    app.write(
        Method::PATCH,
        SETTING,
        Some(&user),
        json!({"chatModel":"alternate"}),
        200,
    )
    .await;
    eventually("quota defers requests", TIMEOUT, || async {
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM work WHERE kind='highlight' AND due_at>unixepoch()",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        (pending == 1).then_some(())
    })
    .await;
    assert_eq!(model.requests("/v1/chat/completions").len(), 1);
    process.terminate().await;
}

#[tokio::test]
async fn highlight_failure_retries_and_stale_answers_are_discarded() {
    let (app, _peer, model, user, db) = setup(false).await;
    model.fail.store(true, Ordering::SeqCst);
    let mut process = worker(&app).await;
    consent(&app, &user, "candidate_metadata").await;
    eventually("retry scheduled", TIMEOUT, || async {
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM highlights h JOIN work w ON w.target='message:'||h.message_id
            WHERE h.attempts=1 AND w.due_at=h.retry_at AND w.state='queued'",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        (pending == 1).then_some(())
    })
    .await;
    model.fail.store(false, Ordering::SeqCst);
    let pause = model.pause();
    app.write(
        Method::PATCH,
        SETTING,
        Some(&user),
        json!({"chatModel":"alternate"}),
        200,
    )
    .await;
    timeout(TIMEOUT, pause.entered.notified()).await.unwrap();
    app.write(
        Method::PATCH,
        SETTING,
        Some(&user),
        json!({"enabled":false}),
        200,
    )
    .await;
    pause.release.notify_one();
    wait_for(&db, "highlight").await;
    let picks: i64 = sqlx::query_scalar("SELECT count(model_facts) FROM highlights")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(picks, 0);
    process.terminate().await;
}

#[tokio::test]
async fn highlights_queue_only_inbox_mail_and_drop_a_backlog_outside_it() {
    let (app, _peer, model, user, db) = setup(false).await;
    consent(&app, &user, "candidate_metadata").await;
    let queued: Vec<String> =
        sqlx::query_scalar("SELECT target FROM work WHERE kind='highlight' ORDER BY target")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(queued, ["message:1", "message:2"]);
    // An older backlog outside the Inbox, queued ahead of it, goes at once rather than a batch at
    // a time ahead of the Inbox's mail.
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400)
        INSERT INTO work(kind,target,due_at)
        SELECT 'highlight','message:'||(1000+i),0 FROM n UNION ALL SELECT 'highlight','message:4',0",
    )
    .execute(&db)
    .await
    .unwrap();
    let mut process = worker(&app).await;
    wait_for(&db, "highlight").await;
    assert_eq!(model.requests("/api/chat").len(), 1);
    // Mail that reached the Inbox without its work (here moved behind sync's back) is caught up
    // by cron and read like any other.
    let read = async || -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM highlights WHERE message_id=4")
            .fetch_one(&db)
            .await
            .unwrap()
    };
    assert_eq!(read().await, 0);
    sqlx::query("UPDATE placements SET folder_id=1 WHERE message_id=4")
        .execute(&db)
        .await
        .unwrap();
    let cron = app.run(&["cron:run", "--once"]).await;
    assert!(
        cron.status.success(),
        "{}",
        String::from_utf8_lossy(&cron.stderr)
    );
    eventually("cron's catch-up is read", TIMEOUT, || async {
        (read().await == 1).then_some(())
    })
    .await;
    process.terminate().await;
}
