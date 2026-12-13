use std::sync::Mutex;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method, StatusCode};
use ring::{agreement, rand::SystemRandom};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use super::{
    delivery::{self, Sender},
    provider, *,
};

const ROOT: &str = "/api/account/notifications";
const INSTALLATION: &str = "ca6339a5-75c4-4a2d-b1ab-f3525cbb0f67";

fn browser_subscription(endpoint: &str) -> Value {
    let key = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new())
        .unwrap();
    json!({"endpoint":endpoint, "expirationTime":null, "keys":{
        "p256dh": URL_SAFE_NO_PAD.encode(key.compute_public_key().unwrap()),
        "auth":URL_SAFE_NO_PAD.encode([1;16]),
    }})
}

async fn account(store: &Store, user: i64, sessions: &[(&str, &str)]) {
    let at = auth::now();
    sqlx::query(
        "INSERT INTO users (id,email,role,password_hash,password_changed_at,created_at)
         VALUES (?,?,'user','$argon2id$fixture',?,?)",
    )
    .bind(user)
    .bind(format!("fixture-{user}@example.test"))
    .bind(at)
    .bind(at)
    .execute(&store.server)
    .await
    .unwrap();
    for (id, token) in sessions {
        sqlx::query(
            "INSERT INTO sessions
            (id,user_id,token_digest,created_at,rotated_at,last_seen_at,expires_at,user_agent)
            VALUES (?,?,?,?,?,?,?,'Chrome/1 Android')",
        )
        .bind(id)
        .bind(user)
        .bind(token_digest(token))
        .bind(at)
        .bind(at)
        .bind(at)
        .bind(at + 3_600_000)
        .execute(&store.server)
        .await
        .unwrap();
    }
}

struct TestServer {
    url: String,
    client: Client,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl TestServer {
    async fn start(store: Store) -> Self {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        auth::validate_config(address).unwrap();
        let queue = riverqueue::Client::builder(store.server.clone())
            .build()
            .unwrap();
        let router = crate::api::router(Server { store, queue });
        let server = tokio::spawn(async move { axum::serve(socket, router).await });
        let url = format!("http://{address}");
        let client = Client::builder().no_proxy().build().unwrap();
        let spec: Value = client
            .get(format!("{url}/openapi.json"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            spec["paths"][ROOT]["put"]["requestBody"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/NotificationDeviceRegistration"
        );
        let transport = &spec["components"]["schemas"]["NotificationDeviceRegistration"];
        for variant in transport["oneOf"].as_array().unwrap() {
            let properties = variant["properties"].as_object().unwrap();
            assert!(properties.contains_key("alwaysNotify"));
            assert!(!properties.contains_key("always_notify"));
            assert!(!properties.contains_key("replace_id"));
            if matches!(
                properties["transport"]["enum"][0].as_str(),
                Some("fcm" | "unifiedpush")
            ) {
                assert!(properties.contains_key("replaceId"));
            }
        }
        assert!(
            spec["paths"][ROOT]["delete"]["responses"]["400"]["content"]["application/json"]
                .is_object()
        );
        assert!(
            spec["components"]["schemas"]["ClaimedNotices"]["properties"]["notifications"]
                .is_object()
        );
        let operation = &spec["paths"][ROOT]["get"]["operationId"];
        assert_eq!(operation, "getAccountNotifications");
        assert_eq!(
            spec["paths"]
                .as_object()
                .unwrap()
                .values()
                .filter_map(Value::as_object)
                .flat_map(serde_json::Map::values)
                .filter(|value| &value["operationId"] == operation)
                .count(),
            1
        );
        Self {
            url,
            client,
            server,
        }
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        self.api(method, &format!("{ROOT}{path}"), token, body)
            .await
    }

    async fn api(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.url))
            .header("Cookie", format!("imapmcp_session={token}"))
            .header("Origin", auth::public_origin().unwrap());
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let code = response.status();
        (code, response.json().await.unwrap())
    }

    async fn activity(&self, token: &str) -> Value {
        let (status, response) = self
            .api(Method::GET, "/api/queue/notifications", token, None)
            .await;
        assert_eq!(status, StatusCode::OK, "{response}");
        response
    }

    async fn retry_delivery(&self, token: &str, id: i64) -> (StatusCode, Value) {
        self.api(
            Method::POST,
            &format!("/api/queue/notifications/{id}/retry"),
            token,
            None,
        )
        .await
    }
}

#[test]
fn endpoints_and_key_material_are_validated_without_sending() {
    for endpoint in [
        "http://fcm.googleapis.com/push",
        "https://fcm.googleapis.com:444/push",
        "https://fcm.googleapis.com.evil.test/push",
        "https://@fcm.googleapis.com/push",
        "https:///user@fcm.googleapis.com/push",
        "https://fcm.googleapis.com/push#credential",
        "https://127.0.0.1/push",
    ] {
        assert!(provider::endpoint(endpoint, Transport::Web).is_err());
    }
    for endpoint in [
        "https://127.1/push",
        "https://0x7f000001/push",
        "https://169.254.169.254/push",
        "https://[::ffff:127.0.0.1]/push",
        "https://[2002:7f00:1::1]/push",
        "https://metadata.google.internal/push",
        "https://host.localhost/push",
        "https://ntfy.sh\\@example.com/push",
        "https://user@ntfy.sh/push",
    ] {
        assert!(provider::endpoint(endpoint, Transport::Unifiedpush).is_err());
    }
    assert!(
        provider::endpoint(
            "https://updates.push.services.mozilla.com/push",
            Transport::Web
        )
        .is_ok()
    );
    assert!(provider::endpoint("https://ntfy.sh/push", Transport::Unifiedpush).is_ok());
    let mut subscription: EncryptedSubscription =
        serde_json::from_value(browser_subscription("https://ntfy.sh/push")).unwrap();
    assert!(provider::validate_keys(&subscription).is_ok());
    subscription.keys.p256dh = URL_SAFE_NO_PAD.encode([4; 65]);
    assert!(provider::validate_keys(&subscription).is_err());
}

#[tokio::test]
async fn scoped_routes_registration_revocation_and_desktop_claims() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(root.path().to_owned()).await.unwrap();
    let (a, a_second, b) = ("a".repeat(43), "b".repeat(43), "c".repeat(43));
    account(
        &store,
        1,
        &[("session-a", &a), ("session-a-second", &a_second)],
    )
    .await;
    account(&store, 2, &[("session-b", &b)]).await;
    let http = TestServer::start(store.clone()).await;
    let (status, first) = http.call(Method::GET, "", &a, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first["enabled"], false);
    let (status, second) = http.call(Method::GET, "", &b, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(second["publicKey"], first["publicKey"]);
    assert_eq!(
        URL_SAFE_NO_PAD
            .decode(first["publicKey"].as_str().unwrap())
            .unwrap()
            .len(),
        65
    );

    let endpoint = "https://fcm.googleapis.com/fcm/send/mock-secret-capability";
    let request = json!({"transport":"web","subscription": browser_subscription(endpoint), "alwaysNotify": true});
    let (status, web) = http.call(Method::PUT, "", &a, Some(request.clone())).await;
    assert_eq!(status, StatusCode::OK, "{web}");
    assert_eq!(web["transport"], "web");
    assert_eq!(web["preview"], false);
    assert_eq!(web["alwaysNotify"], true);
    assert_eq!(
        http.call(Method::PUT, "", &b, Some(request)).await.0,
        StatusCode::CONFLICT
    );
    let web_id = web["id"].as_str().unwrap();
    let sealed: Vec<u8> = sqlx::query_scalar("SELECT credentials FROM push_devices WHERE id=?")
        .bind(web_id)
        .fetch_one(&store.server)
        .await
        .unwrap();
    assert!(
        !sealed
            .windows(endpoint.len())
            .any(|window| window == endpoint.as_bytes())
    );
    assert!(secrets::open(store.root(), 2, &secret_scope(web_id), &sealed).is_err());
    assert_eq!(
        http.call(Method::GET, &format!("?id={web_id}"), &b, None)
            .await
            .1["enabled"],
        false
    );
    assert_eq!(
        http.call(Method::DELETE, "", &b, Some(json!({"id":web_id})))
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    let request = json!({"transport":"desktop","subscription":{"installation":INSTALLATION}});
    let (status, desktop) = http
        .call(Method::PUT, "", &a_second, Some(request.clone()))
        .await;
    assert_eq!(status, StatusCode::OK, "{desktop}");
    let id = desktop["id"].as_str().unwrap();
    assert_ne!(
        http.call(Method::PUT, "", &b, Some(request)).await.1["id"],
        desktop["id"]
    );
    let (status, list) = http.call(Method::GET, "/devices", &a, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list[0]["id"], web_id);
    assert_eq!(list[0]["current"], true);
    assert_eq!(list[0]["name"], "Chrome on Android");
    assert!(!list.to_string().contains("mock-secret-capability"));
    // The owner removes the device once; a repeat names no device.
    for status in [StatusCode::OK, StatusCode::NOT_FOUND] {
        assert_eq!(
            http.call(Method::DELETE, "", &a, Some(json!({"id":web_id})))
                .await
                .0,
            status
        );
    }
    assert_eq!(
        http.call(Method::POST, "/test", &a, Some(json!({"id":id})))
            .await
            .0,
        StatusCode::OK
    );
    let claim = json!({"id":id,"active":true});
    assert_eq!(
        http.call(Method::POST, "/desktop", &a, Some(claim.clone()))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        desktop_wakes(&store, 1, "session-a-second").await.unwrap(),
        [id]
    );
    assert!(
        desktop_wakes(&store, 1, "session-a")
            .await
            .unwrap()
            .is_empty()
    );
    let (status, notices) = http
        .call(Method::POST, "/desktop", &a_second, Some(claim.clone()))
        .await;
    assert_eq!(status, StatusCode::OK, "{notices}");
    assert_eq!(notices["notifications"][0]["test"], true);
    assert_eq!(notices["notifications"][0]["accountId"], "1");
    assert_eq!(notices["unread"], 0);
    assert_eq!(
        http.call(Method::POST, "/desktop", &a_second, Some(claim.clone()))
            .await
            .1["notifications"],
        json!([])
    );
    assert_eq!(
        http.call(Method::POST, "/test", &a_second, Some(json!({"id":id})))
            .await
            .0,
        StatusCode::OK
    );
    sqlx::query("DELETE FROM sessions WHERE id='session-a-second'")
        .execute(&store.server)
        .await
        .unwrap();
    assert_eq!(
        http.call(Method::POST, "/desktop", &a_second, Some(claim))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let contents: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM push_deliveries WHERE device_id=?")
            .bind(id)
            .fetch_one(&store.server)
            .await
            .unwrap();
    assert_eq!(contents, 0);
    let old = browser_subscription("https://ntfy.sh/fixture-old");
    let occupied = browser_subscription("https://ntfy.sh/fixture-occupied");
    let updated = browser_subscription("https://ntfy.sh/fixture-updated");
    let (status, old_device) = http
        .call(
            Method::PUT,
            "",
            &a,
            Some(json!({"transport":"unifiedpush","subscription":old})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{old_device}");
    let old_id = old_device["id"].as_str().unwrap();
    assert_eq!(
        http.call(
            Method::PUT,
            "",
            &b,
            Some(json!({"transport":"unifiedpush","subscription":occupied}))
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        http.call(
            Method::PUT,
            "",
            &a,
            Some(json!({"transport":"unifiedpush","subscription":occupied,"replaceId":old_id}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        http.call(Method::GET, &format!("?id={old_id}"), &a, None)
            .await
            .1["enabled"],
        true
    );
    assert_eq!(
        http.call(
            Method::PUT,
            "",
            &a,
            Some(json!({"transport":"unifiedpush","subscription":updated,"replaceId":old_id}))
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        http.call(Method::GET, &format!("?id={old_id}"), &a, None)
            .await
            .1["enabled"],
        false
    );
    assert_eq!(
        http.call(Method::DELETE, "", &a, None).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        http.call(
            Method::PUT,
            "",
            &a,
            Some(json!({"transport":"web","subscription":"x".repeat(8300)}))
        )
        .await
        .0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
}

struct MockReceiver {
    seen: Mutex<Vec<Value>>,
    result: Mutex<Result<(), provider::Failure>>,
}

impl Sender for MockReceiver {
    async fn send(&self, _: &Store, _: &Device, notice: &Notice) -> Result<(), provider::Failure> {
        self.seen
            .lock()
            .unwrap()
            .push(serde_json::to_value(notice).unwrap());
        *self.result.lock().unwrap()
    }
}

async fn mail_arrival(db: &sqlx::SqlitePool, uid: i64, identity: &str) {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let message: i64 = sqlx::query_scalar(
        "INSERT INTO messages(identity, subject, from_name, snippet, size, arrived_at, body_cached)
         VALUES (?, 'Private subject', 'Private sender', 'Private snippet', 0, unixepoch()-4, 1) RETURNING id",
    ).bind(identity).fetch_one(&mut *tx).await.unwrap();
    sqlx::query(
        "INSERT INTO placements(message_id, folder_id, uid_validity, uid) VALUES (?,1,1,?)",
    )
    .bind(message)
    .bind(uid)
    .execute(&mut *tx)
    .await
    .unwrap();
    crate::db::work::enqueue(
        &mut tx,
        crate::db::work::Kind::Notify,
        &format!("message:{message}"),
        1,
        0,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn process(store: &Store, sender: &impl Sender) -> anyhow::Result<usize> {
    delivery::schedule(store).await?;
    delivery::process_with(store, sender).await
}

async fn inbox(db: &sqlx::SqlitePool) {
    sqlx::query("INSERT INTO accounts (type,id,provider,label,email,host,port,security,username,secret)
                 VALUES ('mail',1,'other','fixture','fixture@example.test','fixture.test',993,'tls','fixture',x'00')")
        .execute(db).await.unwrap();
    sqlx::query(
        "INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity)
                 VALUES (1,1,'INBOX','Inbox',1,'inbox',1)",
    )
    .execute(db)
    .await
    .unwrap();
}

#[tokio::test]
async fn durable_arrivals_retry_redact_suppress_and_deduplicate() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(root.path().to_owned()).await.unwrap();
    let token = "z".repeat(43);
    account(&store, 1, &[("session-z", &token)]).await;
    let http = TestServer::start(store.clone()).await;
    let subscription = browser_subscription("https://fcm.googleapis.com/fcm/send/mock-delivery");
    let (status, device) = http
        .call(
            Method::PUT,
            "",
            &token,
            Some(json!({"transport":"web","subscription":subscription})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{device}");
    let id = device["id"].as_str().unwrap();
    sqlx::query("UPDATE push_devices SET created_at=0")
        .execute(&store.server)
        .await
        .unwrap();
    let mailbox = store.mailbox(1).await.unwrap();
    inbox(&mailbox.db).await;
    let mock = MockReceiver {
        seen: Mutex::new(Vec::new()),
        result: Mutex::new(Err(provider::Failure::Http(429))),
    };
    mail_arrival(&mailbox.db, 1, "first").await;
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(
        mock.seen.lock().unwrap()[0]["body"],
        "New mail in your Inbox."
    );
    assert!(!mock.seen.lock().unwrap()[0].to_string().contains("Private"));
    assert_eq!(process(&store, &mock).await.unwrap(), 0);
    let status = http
        .call(Method::GET, &format!("?id={id}"), &token, None)
        .await
        .1;
    assert_eq!(status["error"], "Push service returned HTTP 429.");
    assert_eq!(status["lastDeliveredAt"], Value::Null);
    let activity = http.activity(&token).await;
    assert_eq!(activity["counts"]["retrying"], 1);
    assert_eq!(activity["problems"][0]["state"], "retry");
    let (observed, next): (i64, i64) = sqlx::query_as(
        "SELECT o.recorded_at,p.available_at FROM push_outcomes o JOIN push_deliveries p USING (user_id,device_id,notice_id)",
    ).fetch_one(&store.server).await.unwrap();
    assert_eq!(next - observed, 15_000);

    // Replay the staging row as if a process had exited between the two SQLite commits.
    sqlx::query("INSERT INTO work(kind,target) VALUES ('notify','message:1')")
        .execute(&mailbox.db)
        .await
        .unwrap();
    sqlx::query("UPDATE push_deliveries SET available_at=0")
        .execute(&store.server)
        .await
        .unwrap();
    *mock.result.lock().unwrap() = Ok(());
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    let seen = mock.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0]["id"], seen[1]["id"]);
    let (status, _) = http
        .call(
            Method::PUT,
            "",
            &token,
            Some(json!({"transport":"web","subscription":subscription,"preview":true})),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    mail_arrival(&mailbox.db, 2, "second").await;
    record_presence(&store, 1, "session-z", "connection-z", id, true)
        .await
        .unwrap();
    record_presence(&store, 1, "session-z", "connection-z-other", id, true)
        .await
        .unwrap();
    record_presence(&store, 1, "session-z", "connection-z-other", id, false)
        .await
        .unwrap();
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(mock.seen.lock().unwrap().len(), 2);
    record_presence(&store, 1, "session-z", "connection-z", id, false)
        .await
        .unwrap();
    mail_arrival(&mailbox.db, 3, "third").await;
    sqlx::query("UPDATE placements SET seen=1 WHERE uid=3")
        .execute(&mailbox.db)
        .await
        .unwrap();
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(mock.seen.lock().unwrap().len(), 2);
    mail_arrival(&mailbox.db, 4, "fourth").await;
    *mock.result.lock().unwrap() = Err(provider::Failure::Expired);
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(mock.seen.lock().unwrap()[2]["title"], "Private sender");
    assert_eq!(
        mock.seen.lock().unwrap()[2]["body"],
        "Private subject\nPrivate snippet"
    );
    assert_eq!(
        http.call(Method::GET, "/devices", &token, None).await.1,
        json!([])
    );
    let activity = http.activity(&token).await;
    assert_eq!(
        activity["counts"],
        json!({
            "waiting":0,"running":0,"retrying":0,"failed":1,"done":1,"cancelled":2,"uncertain":0
        })
    );
    assert_eq!(activity["problems"][0]["canRetry"], false);
    assert_eq!(
        activity["problems"][0]["error"],
        "The push subscription expired."
    );
}

#[tokio::test]
async fn explicit_retry_requires_a_current_confirmed_rejection() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(root.path().to_owned()).await.unwrap();
    let token = "a".repeat(43);
    let other = "b".repeat(43);
    account(
        &store,
        1,
        &[("session-a", &token), ("device-session", &"c".repeat(43))],
    )
    .await;
    account(&store, 2, &[("session-b", &other)]).await;
    let http = TestServer::start(store.clone()).await;
    let (status, saved) = http.call(
        Method::PUT, "", &"c".repeat(43),
        Some(json!({"transport":"web","subscription":browser_subscription("https://fcm.googleapis.com/fcm/send/mock-retry")})),
    ).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let device_id = saved["id"].as_str().unwrap();
    sqlx::query("UPDATE push_devices SET created_at=0")
        .execute(&store.server)
        .await
        .unwrap();
    let mailbox = store.mailbox(1).await.unwrap();
    inbox(&mailbox.db).await;
    let mock = MockReceiver {
        seen: Mutex::new(Vec::new()),
        result: Mutex::new(Err(provider::Failure::Http(403))),
    };
    let no_retry = (StatusCode::OK, json!({"retried":0}));
    let retried = (StatusCode::OK, json!({"retried":1}));

    mail_arrival(&mailbox.db, 1, "permanent-rejection").await;
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    let activity = http.activity(&token).await;
    let problem = &activity["problems"][0];
    let rejected_id = problem["id"].as_i64().unwrap();
    assert_eq!(activity["counts"]["failed"], 1);
    assert_eq!(problem["canRetry"], true);
    assert!(problem.get("title").is_none());
    assert_eq!(
        http.retry_delivery("", rejected_id).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(http.retry_delivery(&other, rejected_id).await, no_retry);
    assert_eq!(http.activity(&other).await["counts"]["failed"], 0);

    record_presence(&store, 1, "device-session", "active", device_id, true)
        .await
        .unwrap();
    assert_eq!(http.retry_delivery(&token, rejected_id).await, no_retry);
    record_presence(&store, 1, "device-session", "active", device_id, false)
        .await
        .unwrap();
    sqlx::query("UPDATE placements SET seen=1 WHERE uid=1")
        .execute(&mailbox.db)
        .await
        .unwrap();
    assert_eq!(http.retry_delivery(&token, rejected_id).await, no_retry);
    sqlx::query("UPDATE placements SET seen=0 WHERE uid=1")
        .execute(&mailbox.db)
        .await
        .unwrap();

    let (first, second) = tokio::join!(
        http.retry_delivery(&token, rejected_id),
        http.retry_delivery(&token, rejected_id),
    );
    assert!((first == retried && second == no_retry) || (first == no_retry && second == retried));
    let activity = http.activity(&token).await;
    assert_eq!(activity["counts"]["failed"], 0);
    assert_eq!(activity["counts"]["retrying"], 1);
    *mock.result.lock().unwrap() = Ok(());
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(http.activity(&token).await["counts"]["done"], 1);
    assert_eq!(http.retry_delivery(&token, rejected_id).await, no_retry);

    mail_arrival(&mailbox.db, 2, "uncertain-gateway").await;
    *mock.result.lock().unwrap() = Err(provider::Failure::Http(503));
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    let activity = http.activity(&token).await;
    assert_eq!(activity["counts"]["uncertain"], 1);
    assert_eq!(activity["problems"][0]["canRetry"], false);
    assert_eq!(
        http.retry_delivery(&token, activity["problems"][0]["id"].as_i64().unwrap())
            .await,
        no_retry
    );

    mail_arrival(&mailbox.db, 3, "rejected-then-rebound").await;
    *mock.result.lock().unwrap() = Err(provider::Failure::Http(403));
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    let rebound_id = http.activity(&token).await["problems"][0]["id"]
        .as_i64()
        .unwrap();
    assert_eq!(http.retry_delivery(&token, rebound_id).await, retried);
    sqlx::query("UPDATE push_devices SET generation='new-consent'")
        .execute(&store.server)
        .await
        .unwrap();
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    assert_eq!(http.activity(&token).await["counts"]["cancelled"], 1);

    mail_arrival(&mailbox.db, 4, "rejected-then-expired").await;
    assert_eq!(process(&store, &mock).await.unwrap(), 1);
    let last_rejected: i64 =
        sqlx::query_scalar("SELECT id FROM push_outcomes WHERE outcome='rejected'")
            .fetch_one(&store.server)
            .await
            .unwrap();
    assert_ne!(last_rejected, rejected_id);
    sqlx::query("UPDATE sessions SET expires_at=0 WHERE id='device-session'")
        .execute(&store.server)
        .await
        .unwrap();
    assert_eq!(http.retry_delivery(&token, last_rejected).await, no_retry);
    sqlx::query("UPDATE sessions SET expires_at=? WHERE id='device-session'")
        .bind(auth::now() + 60_000)
        .execute(&store.server)
        .await
        .unwrap();

    // Retry an eligible rejection, then revoke the device before another send.
    assert_eq!(http.retry_delivery(&token, last_rejected).await, retried);
    sqlx::query("DELETE FROM sessions WHERE id='device-session'")
        .execute(&store.server)
        .await
        .unwrap();
    assert_eq!(http.retry_delivery(&token, last_rejected).await, no_retry);
    assert_eq!(process(&store, &mock).await.unwrap(), 0);
    let activity = http.activity(&token).await;
    assert_eq!(activity["counts"]["cancelled"], 2);
    assert_eq!(activity["counts"]["done"], 1);
    assert_eq!(activity["counts"]["uncertain"], 1);
    assert_eq!(mock.seen.lock().unwrap().len(), 5);
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM live_events WHERE topic='activity'")
        .fetch_one(&mailbox.db)
        .await
        .unwrap();
    assert!(events > 0);
}

#[tokio::test]
async fn restart_does_not_replay_unconfirmed_attempts() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let after_upgrade = Store::open(root.path().to_owned()).await?;
    account(&after_upgrade, 1, &[("old-session", "synthetic-token")]).await;
    sqlx::query(
        "INSERT INTO push_devices(id,user_id,session_id,transport,credentials,preview,always_notify,created_at,generation)
         VALUES(hex(zeroblob(32)),1,'old-session','web',x'00',0,0,1,'old')",
    )
    .execute(&after_upgrade.server)
    .await?;
    after_upgrade.mailbox(1).await?;
    let at = auth::now();
    for (notice_id, expires_at, send_started_at) in [
        ("lost-acknowledgment", at + 60_000, Some(at - 10_000)),
        ("expired-before-send", at - 1, None),
        ("safe-lease-recovery", at + 60_000, None),
    ] {
        sqlx::query(
            "INSERT INTO push_deliveries(device_id,user_id,notice_id,available_at,expires_at,attempts,
                 lease_token,lease_until,send_started_at)
             SELECT id,1,?,1,?,1,'interrupted-worker',?,? FROM push_devices",
        ).bind(notice_id).bind(expires_at).bind(at - 1).bind(send_started_at)
            .execute(&after_upgrade.server).await?;
    }
    drop(after_upgrade);
    let store = Store::open(root.path().to_owned()).await?;
    let mock = MockReceiver {
        seen: Mutex::new(Vec::new()),
        result: Mutex::new(Ok(())),
    };
    assert_eq!(process(&store, &mock).await?, 1);
    assert_eq!(process(&store, &mock).await?, 0);
    assert_eq!(mock.seen.lock().unwrap()[0]["id"], "safe-lease-recovery");
    let outcomes: Vec<(String, String)> =
        sqlx::query_as("SELECT notice_id,outcome FROM push_outcomes ORDER BY notice_id")
            .fetch_all(&store.server)
            .await?;
    assert_eq!(
        outcomes,
        [
            ("expired-before-send".into(), "expired".into()),
            ("lost-acknowledgment".into(), "uncertain".into()),
            ("safe-lease-recovery".into(), "accepted".into()),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn classification_holds_notifications_until_settled_or_deadline() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    account(&store, 1, &[("session", "synthetic-token")]).await;
    sqlx::query("INSERT INTO push_devices(id,user_id,session_id,transport,credentials,preview,always_notify,created_at,generation)
        VALUES (?,1,'session','web',X'00',0,0,0,'fixture')")
        .bind("a".repeat(64)).execute(&store.server).await?;
    let mailbox = store.mailbox(1).await?;
    let db = &mailbox.db;
    inbox(db).await;
    sqlx::raw_sql(
        "INSERT INTO configuration(key,value,updated_at) VALUES ('ai.tagging.enabled','true',0);
        INSERT INTO tags(name,color) VALUES ('Fixture','blue');",
    )
    .execute(db)
    .await?;
    let mock = MockReceiver {
        seen: Mutex::new(Vec::new()),
        result: Mutex::new(Ok(())),
    };
    for (index, release) in ["classified", "failed", "deadline", "disabled"]
        .into_iter()
        .enumerate()
    {
        let id = index as i64 + 1;
        mail_arrival(db, id, release).await;
        sqlx::query("INSERT INTO work(kind,target,generation) VALUES ('classify',?,1)")
            .bind(format!("message:{id}"))
            .execute(db)
            .await?;
        assert_eq!(process(&store, &mock).await?, 0, "{release}");
        match release {
            "classified" => {
                sqlx::query("UPDATE messages SET classified_generation=1 WHERE id=?")
                    .bind(id)
                    .execute(db)
                    .await?;
                sqlx::query("DELETE FROM work WHERE kind='classify' AND target=?")
                    .bind(format!("message:{id}"))
                    .execute(db)
                    .await?;
            }
            "failed" => {
                sqlx::query("UPDATE work SET state='failed' WHERE kind='classify' AND target=?")
                    .bind(format!("message:{id}"))
                    .execute(db)
                    .await?;
            }
            "deadline" => {
                sqlx::query("UPDATE work SET created_at=unixepoch()-31 WHERE target=?")
                    .bind(format!("message:{id}"))
                    .execute(db)
                    .await?;
                sqlx::query("UPDATE messages SET arrived_at=unixepoch()-31 WHERE id=?")
                    .bind(id)
                    .execute(db)
                    .await?;
            }
            "disabled" => {
                sqlx::query(
                    "UPDATE configuration SET value='false' WHERE key='ai.tagging.enabled'",
                )
                .execute(db)
                .await?;
            }
            _ => unreachable!(),
        }
        sqlx::query("UPDATE work SET due_at=0 WHERE kind='notify'")
            .execute(db)
            .await?;
        assert_eq!(process(&store, &mock).await?, 1, "{release}");
        assert_eq!(process(&store, &mock).await?, 0);
    }
    assert_eq!(mock.seen.lock().unwrap().len(), 4);
    Ok(())
}
