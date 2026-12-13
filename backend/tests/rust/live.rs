use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

use reqwest::{Method, header};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio_tungstenite::tungstenite::{Error, Message};

use crate::{
    openapi::{elements, members, names, resolve, strings},
    support::{App, Live, User, eventually, response, string},
};

fn properties<'a>(spec: &'a Value, schema: &'a Value) -> BTreeMap<&'a str, &'a Value> {
    let schema = resolve(spec, schema);
    let mut fields: BTreeMap<_, _> = members(&schema["properties"]).collect();
    for part in elements(&schema["allOf"]) {
        fields.extend(properties(spec, part));
    }
    fields
}

fn contract(spec: &Value) {
    let operation = &spec["paths"]["/live"]["get"];
    assert_eq!(operation["operationId"], "openLiveEvents");
    assert_eq!(operation["security"], json!([{"session":[]}]));
    assert_eq!(operation["parameters"][0]["name"], "Origin");
    assert_eq!(operation["parameters"][0]["required"], true);
    let accepted = &operation["responses"]["101"];
    assert_eq!(accepted["description"], "websocket upgrade");
    assert!(accepted["headers"]["upgrade"].is_object());
    assert!(accepted["headers"]["connection"].is_object());
    assert!(accepted.get("content").is_none());
    let protocol = &operation["x-websocket"];
    for (field, value) in members(
        &json!({"contentType":"application/json","maxClientFrameBytes":1024,
        "maxClientMessageBytes":1024,"maxConnectionsPerUser":10,"maxTextMessagesPerMinute":120,"maxSnapshotMessageBytes":65536}),
    ) {
        assert_eq!(&protocol[field], value);
    }
    let models = &spec["components"]["schemas"];
    let variants = |direction: &str, model: &str| {
        assert_eq!(
            protocol[direction]["$ref"],
            format!("#/components/schemas/{model}")
        );
        elements(&models[model]["oneOf"])
            .iter()
            .map(|schema| {
                let fields = properties(spec, schema);
                (string(&fields["type"]["const"]), fields)
            })
            .collect::<BTreeMap<_, _>>()
    };
    let client = variants("clientMessage", "LiveClientMessage");
    assert_eq!(
        client.keys().copied().collect::<Vec<_>>(),
        ["ping", "presence", "subscribe", "watch"]
    );
    assert_eq!(
        client["presence"].keys().copied().collect::<Vec<_>>(),
        ["active", "subscriptionId", "type", "visible"]
    );
    assert_eq!(
        client["watch"].keys().copied().collect::<Vec<_>>(),
        ["folder", "mailAccountId", "type"]
    );
    assert_eq!(client["subscribe"]["topics"]["maxItems"], 2);
    assert_eq!(
        models["LiveSubscriptionTopic"]["enum"],
        json!(["system", "ai-usage"])
    );
    let server = variants("serverMessage", "LiveServerMessage");
    assert_eq!(
        server.keys().copied().collect::<Vec<_>>(),
        [
            "desktop-notifications",
            "events",
            "heartbeat",
            "pong",
            "ready",
            "resync",
            "watch-unavailable"
        ]
    );
    let system = &spec["paths"]["/api/system"]["get"];
    assert_eq!(system["security"], json!([{"session":[]}]));
    for status in ["200", "401", "500"] {
        assert!(system["responses"][status].is_object());
    }
    assert_eq!(
        system["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/SystemInfo"
    );
    assert_eq!(server["events"]["accountId"]["type"], "string");
    assert_eq!(
        server["resync"].keys().copied().collect::<Vec<_>>(),
        ["accountId", "status", "system", "type", "usage"]
    );
    assert_eq!(
        server["desktop-notifications"]
            .keys()
            .copied()
            .collect::<Vec<_>>(),
        ["subscriptionId", "type"]
    );
    assert_eq!(
        server["events"]["events"]["items"]["$ref"],
        "#/components/schemas/LiveEvent"
    );
    for (field, component) in [
        ("status", "UserStatus"),
        ("system", "LiveSystemSnapshot"),
        ("usage", "UsageSummary"),
    ] {
        for variant in ["resync", "events"] {
            assert!(
                server[variant][field]
                    .to_string()
                    .contains(&format!("#/components/schemas/{component}"))
            );
        }
    }
    let event_types: BTreeSet<_> = elements(&models["LiveEvent"]["anyOf"])
        .iter()
        .map(|part| string(&part["$ref"]).rsplit('/').next().unwrap())
        .collect();
    assert_eq!(
        event_types,
        ["LiveInvalidationEvent", "LiveSyncEvent"]
            .into_iter()
            .collect()
    );
    assert!(
        models["LiveInvalidationEvent"]["properties"]
            .get("created_at")
            .is_some()
    );
    assert!(
        models["LiveInvalidationEvent"]["properties"]
            .get("createdAt")
            .is_none()
    );
    assert_eq!(models["LiveEmptyPayload"]["additionalProperties"], false);
    assert_eq!(
        strings(&models["LiveInvalidationTopic"]["enum"]),
        [
            "mail",
            "settings",
            "activity",
            "connection",
            "queue",
            "ai-usage"
        ]
        .into_iter()
        .collect()
    );
    assert_eq!(models["LiveSyncTopic"]["enum"], json!(["sync"]));
    assert_eq!(models["LiveSyncSource"]["enum"], json!(["groupware"]));
}

async fn setup() -> (App, User, SqlitePool) {
    let mut app = App::new();
    app.start("--http-only").await;
    let user = app.register("socket").await;
    app.get("/api/messages", Some(&user), 200).await;
    let db = app.db(Some(&user)).await;
    sqlx::raw_sql(
        "INSERT INTO accounts(id,type,label,email) VALUES(1,'mail','Sample','socket@example.test');
        INSERT INTO folders(id, account_id, path, name, selectable, uid_validity)
        VALUES(2,1,'Sent','Sent',1,42),(3,1,'Archive','Archive',1,42);",
    )
    .execute(&db)
    .await
    .unwrap();
    (app, user, db)
}

async fn cursor(db: &SqlitePool) -> i64 {
    sqlx::query_scalar("SELECT coalesce(max(id),0) FROM live_events")
        .fetch_one(db)
        .await
        .unwrap()
}

fn resync(message: &Value, user: &User, panels: &[&str], status: bool) {
    let mut expected = BTreeSet::from(["type", "accountId"]);
    expected.extend(panels);
    if status {
        expected.insert("status");
        assert_eq!(
            message["status"]["account"]["id"]
                .as_i64()
                .unwrap()
                .to_string(),
            user.id
        );
    }
    assert_eq!(names(message), expected);
    assert_eq!(message["type"], "resync");
    assert_eq!(message["accountId"], user.id);
}

async fn welcome(socket: &mut Live, user: &User, cursor: i64, status: bool) -> Value {
    assert_eq!(socket.read().await, json!({"type":"ready","cursor":cursor}));
    let report = socket.read().await;
    resync(&report, user, &[], status);
    report
}

// The socket protocol allows snapshots to be absent on errors or under load.
// The panel test below checks their presence, contents and size limits separately.
async fn connect(socket: &mut Live, user: &User, cursor: i64) {
    assert_eq!(socket.read().await, json!({"type":"ready","cursor":cursor}));
    let report = socket.read().await;
    resync(&report, user, &[], report.get("status").is_some());
}

async fn ping(socket: &mut Live) {
    socket.send(json!({"type":"ping"})).await;
    assert_eq!(socket.wait("pong").await, json!({"type":"pong"}));
}

async fn open_signup(app: &App, owner: &User) {
    app.write(
        Method::PUT,
        "/api/admin/settings",
        Some(owner),
        json!({"signup":"open"}),
        200,
    )
    .await;
}

#[tokio::test]
async fn live_upgrade_contract_limits_and_session_revocation() {
    let (app, owner, db) = setup().await;
    contract(&app.get("/openapi.json", None, 200).await);
    for (session, origins, status) in [
        (None, vec![app.origin()], 401),
        (Some(&owner), vec![], 403),
        (Some(&owner), vec!["https://invalid.example"], 403),
        (Some(&owner), vec![app.origin(), app.origin()], 403),
    ] {
        let mut request = app
            .request(Method::GET, "/live")
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==");
        if let Some(user) = session {
            request = request.header(header::COOKIE, &user.cookie);
        }
        for origin in origins {
            request = request.header(header::ORIGIN, origin);
        }
        response(request, status).await;
    }
    let newest = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, newest).await;
    let frame = format!("{:1024}", r#"{"type":"ping"}"#);
    socket.send_text(frame.clone()).await;
    assert_eq!(socket.read().await, json!({"type":"pong"}));
    socket.send_text(format!("{frame} ")).await;
    assert!(matches!(
        socket.frame().await,
        None | Some(Ok(Message::Close(_))) | Some(Err(Error::Protocol(_)))
    ));
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, newest).await;
    socket
        .send(json!({"type":"subscribe","topics":["system","system","ai-usage"]}))
        .await;
    close(&mut socket, 4400, "Invalid live message").await;
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, newest).await;
    sqlx::query("DELETE FROM sessions WHERE user_id=?")
        .bind(owner.id.parse::<i64>().unwrap())
        .execute(&app.db(None).await)
        .await
        .unwrap();
    close(&mut socket, 4401, "Session expired").await;
}

async fn close(socket: &mut Live, code: u16, reason: &str) {
    let Some(Ok(Message::Close(Some(frame)))) = socket.frame().await else {
        panic!("expected close {code}");
    };
    assert_eq!(u16::from(frame.code), code);
    assert_eq!(frame.reason.as_str(), reason);
}

async fn watch(socket: &mut Live, folder: &str, account: Option<i64>) {
    let mut body = json!({"type":"watch","folder":folder});
    if let Some(account) = account {
        body["mailAccountId"] = json!(account);
    }
    socket.send(body).await;
}

async fn presence(socket: &mut Live, active: bool, device: Option<&str>) {
    let mut body = json!({"type":"presence","active":active,"visible":active});
    if let Some(device) = device {
        body["subscriptionId"] = json!(device);
    }
    socket.send(body).await;
}

async fn subscribe(socket: &mut Live, topics: &[&str]) {
    socket
        .send(json!({"type":"subscribe","topics":topics}))
        .await;
}

#[tokio::test]
async fn live_viewer_leases_are_per_peer() {
    let (app, owner, db) = setup().await;
    let active = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT folder_id FROM folder_watches WHERE expires_at>unixepoch() ORDER BY folder_id",
        )
        .fetch_all(&db)
    };
    let index = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, index).await;
    watch(&mut socket, "Sent", Some(1)).await;
    ping(&mut socket).await;
    assert_eq!(active().await.unwrap(), [2]);
    {
        let mut second = app.live(&owner).await;
        connect(&mut second, &owner, index).await;
        watch(&mut second, "Archive", None).await;
        ping(&mut second).await;
        assert_eq!(active().await.unwrap(), [2, 3]);
        watch(&mut socket, "Sent", Some(999)).await;
        assert_eq!(
            socket.wait("watch-unavailable").await,
            json!({"type":"watch-unavailable","folder":"Sent"})
        );
        assert_eq!(active().await.unwrap(), [3]);
        watch(&mut socket, "Sent", Some(1)).await;
        watch(&mut socket, "", None).await;
        ping(&mut socket).await;
        assert_eq!(active().await.unwrap(), [3]);
    }
    watch(&mut socket, "Sent", Some(1)).await;
    ping(&mut socket).await;
    drop(socket);
    eventually(
        "WebSocket view-interest cleanup",
        Duration::from_secs(5),
        || async {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM folder_watches")
                .fetch_one(&db)
                .await
                .unwrap();
            (count == 0).then_some(())
        },
    )
    .await;
}

#[tokio::test]
async fn live_desktop_presence() {
    let (app, owner, db) = setup().await;
    let server = app.db(None).await;
    let id = owner.id.parse::<i64>().unwrap();
    let session: String = sqlx::query_scalar("SELECT id FROM sessions WHERE user_id=?")
        .bind(id)
        .fetch_one(&server)
        .await
        .unwrap();
    let device = "f".repeat(64);
    sqlx::query("INSERT INTO push_devices(id,user_id,session_id,transport,credentials,preview,always_notify,created_at,generation)
        VALUES (?,?,?,'desktop',x'',0,0,0,'synthetic')").bind(&device).bind(id).bind(session).execute(&server).await.unwrap();
    let devices = || {
        sqlx::query_scalar::<_, String>("SELECT device_id FROM push_presence").fetch_all(&server)
    };
    let index = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, index).await;
    presence(&mut socket, true, Some(&device)).await;
    subscribe(&mut socket, &["system"]).await;
    ping(&mut socket).await;
    assert_eq!(devices().await.unwrap(), [device.as_str()]);
    sqlx::query(
        "INSERT INTO push_deliveries(device_id,user_id,notice_id,available_at,expires_at)
        VALUES(?,?,'socket-test',0,(unixepoch()+60)*1000)",
    )
    .bind(&device)
    .bind(id)
    .execute(&server)
    .await
    .unwrap();
    // A desktop app hears of pending notices while visible too: its claim says whether it is in front.
    assert_eq!(
        socket.wait("desktop-notifications").await,
        json!({"type":"desktop-notifications","subscriptionId":device})
    );
    presence(&mut socket, false, Some(&device)).await;
    assert_eq!(
        socket.wait("desktop-notifications").await,
        json!({"type":"desktop-notifications","subscriptionId":device})
    );
    assert!(devices().await.unwrap().is_empty());
    presence(&mut socket, true, None).await;
    // Returning to the foreground restores the subscribed panel. The separate
    // snapshot test verifies full status and AI usage against their REST resources.
    let resumed = socket.wait("resync").await;
    resync(
        &resumed,
        &owner,
        &["system"],
        resumed.get("status").is_some(),
    );
}

#[tokio::test]
async fn live_coalesces_events_and_resynchronizes_after_cursor_gaps() {
    let (app, owner, db) = setup().await;
    open_signup(&app, &owner).await;
    let other = app.register("isolated-socket").await;
    app.get("/api/messages", Some(&other), 200).await;
    sqlx::query("INSERT INTO live_events(topic,created_at) VALUES('mail',9)")
        .execute(&app.db(Some(&other)).await)
        .await
        .unwrap();
    let before = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, before).await;
    let inserted: Vec<(i64, String, i64)> = sqlx::query_as(
        "INSERT INTO live_events(topic,created_at)
        VALUES('mail',1234),('mail',1250),('sync',1300),('settings',1400),
        ('connection',1500),('activity',1600),('ai-usage',1700)
        RETURNING id, topic, created_at",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let report = socket.wait("events").await;
    assert_eq!(report["accountId"], owner.id);
    let mut fields = BTreeSet::from(["type", "accountId", "events", "cursor"]);
    if let Some(status) = report.get("status") {
        fields.insert("status");
        assert_eq!(
            status["account"]["id"].as_i64().unwrap().to_string(),
            owner.id
        );
    }
    assert_eq!(names(&report), fields);
    assert_eq!(report["cursor"], inserted.last().unwrap().0);
    let expected: Vec<_> = inserted
        .into_iter()
        .enumerate()
        // A batch keeps the first event for each topic.
        .filter(|(index, _)| *index != 1)
        .map(|(_, (id, topic, at))| {
            json!({"id":id,"topic":topic,"created_at":at,
            "payload":if topic=="sync" { json!({"source":"groupware"}) } else { json!({}) }})
        })
        .collect();
    assert_eq!(report["events"], json!(expected));
    let server = app.db(None).await;
    let mut job = server.begin().await.unwrap();
    let job_id = sqlx::query(
        "INSERT INTO river_job(kind,state,args) VALUES('fixture','pending',jsonb('{}'))",
    )
    .execute(&mut *job)
    .await
    .unwrap()
    .last_insert_rowid();
    sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES(?,?)")
        .bind(job_id)
        .bind(owner.id.parse::<i64>().unwrap())
        .execute(&mut *job)
        .await
        .unwrap();
    job.commit().await.unwrap();
    let queue = socket.wait("events").await;
    assert_eq!(queue["cursor"], report["cursor"]);
    let [item] = elements(&queue["events"]) else {
        panic!("{queue}")
    };
    assert_eq!(
        item,
        &json!({"id":queue["cursor"],"topic":"queue","payload":{},"created_at":item["created_at"]})
    );
    assert!(item["created_at"].as_i64().unwrap() > 1700);
    let mut tx = db.begin().await.unwrap();
    let missing = sqlx::query("INSERT INTO live_events(topic) VALUES('mail')")
        .execute(&mut *tx)
        .await
        .unwrap()
        .last_insert_rowid();
    sqlx::query("INSERT INTO live_events(topic) VALUES('settings')")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM live_events WHERE id=?")
        .bind(missing)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let snapshot = socket.wait("resync").await;
    resync(&snapshot, &owner, &[], snapshot.get("status").is_some());
    sqlx::query(
        "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<129)
        INSERT INTO live_events(topic) SELECT 'mail' FROM seq",
    )
    .execute(&db)
    .await
    .unwrap();
    let snapshot = socket.wait("resync").await;
    resync(&snapshot, &owner, &[], snapshot.get("status").is_some());
    drop(socket);
    let mut socket = app.live(&owner).await;
    connect(&mut socket, &owner, cursor(&db).await).await;
    ping(&mut socket).await;
}

async fn hidden_pong(socket: &mut Live) {
    for _ in 0..10 {
        let message = socket.read().await;
        if message == json!({"type":"pong"}) {
            return;
        }
        assert!(
            matches!(
                string(&message["type"]),
                "desktop-notifications" | "heartbeat"
            ),
            "{message}"
        );
        for panel in ["status", "system", "usage"] {
            assert!(message.get(panel).is_none());
        }
    }
    panic!("hidden WebSocket did not reply to ping");
}

#[tokio::test]
async fn live_snapshots_match_rest_and_preserve_small_messages() {
    let (app, owner, db) = setup().await;
    open_signup(&app, &owner).await;
    let other = app.register("panel-socket").await;
    assert_eq!(
        app.get("/api/auth/session", Some(&other), 200).await["user"]["role"],
        "user"
    );
    let health = response(app.request(Method::GET, "/health"), 200).await;
    assert!(
        health.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/plain")
    );
    assert_eq!(health.text().await.unwrap(), "ok");
    assert_eq!(
        app.get("/api/system", None, 401).await,
        json!({"message":"Sign in to continue."})
    );
    let mailbox = app.path().join("users").join(&other.id);
    assert!(!mailbox.exists());
    let system = app.get("/api/system", Some(&other), 200).await;
    assert!(!mailbox.exists());
    assert_eq!(
        names(&system),
        [
            "version",
            "runtime",
            "platform",
            "architecture",
            "database",
            "databaseVersion",
            "storage"
        ]
        .into_iter()
        .collect()
    );
    assert_eq!(
        system["storage"],
        json!({"total": 0, "parts": [], "measuring": false})
    );
    assert!(
        members(&system)
            .filter(|(name, _)| *name != "storage")
            .all(|(_, value)| !string(value).is_empty())
    );
    assert_eq!(system["database"], "SQLite");
    assert_eq!(system["runtime"], "Rust");
    // The live snapshot carries the runtime facts; storage is measured only on request.
    let mut system = system;
    system.as_object_mut().unwrap().remove("storage");
    let usage_path = "/api/ai/usage";
    app.get(usage_path, Some(&other), 200).await;
    app.get("/api/admin/system", Some(&other), 403).await;
    let other_db = app.db(Some(&other)).await;
    for (db, model) in [(&db, "workspace-usage"), (&other_db, "other-tenant-usage")] {
        sqlx::query("INSERT INTO ai_requests(purpose,provider,model,duration_ms,items,ok,created_at) VALUES('embed','ollama',?,5,2,1,unixepoch()*1000)")
            .bind(model).execute(db).await.unwrap();
    }
    let usage = app.get(usage_path, Some(&owner), 200).await;
    assert_eq!(
        elements(&usage)
            .iter()
            .map(|row| string(&row["model"]))
            .collect::<Vec<_>>(),
        ["workspace-usage"]
    );
    let mut rest = app.get("/api/status", Some(&owner), 200).await;
    let index = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    let mut initial = welcome(&mut socket, &owner, index, true).await["status"].clone();
    for snapshot in [&mut rest, &mut initial] {
        snapshot.as_object_mut().unwrap().remove("serverTime");
    }
    assert_eq!(rest, initial);
    for (topic, key, expected) in [("system", "system", &system), ("ai-usage", "usage", &usage)] {
        subscribe(&mut socket, &[topic]).await;
        let panel = socket.wait("events").await;
        assert_eq!(
            names(&panel),
            ["type", "accountId", "events", "cursor", key]
                .into_iter()
                .collect()
        );
        assert_eq!(panel["events"], json!([]));
        assert_eq!(panel["cursor"], index);
        assert_eq!(&panel[key], expected);
    }
    sqlx::raw_sql("INSERT INTO ai_requests(purpose,provider,model,duration_ms,items,ok,created_at)
        VALUES('embed','ollama','workspace-usage',7,1,1,unixepoch()*1000); INSERT INTO live_events(topic) VALUES('ai-usage');").execute(&db).await.unwrap();
    let update = socket.wait("events").await;
    let usage = app.get(usage_path, Some(&owner), 200).await;
    assert_eq!(
        names(&update),
        ["type", "accountId", "events", "cursor", "usage"]
            .into_iter()
            .collect()
    );
    assert_eq!(update["events"][0]["topic"], "ai-usage");
    assert_eq!(update["usage"], usage);
    presence(&mut socket, false, None).await;
    subscribe(&mut socket, &["system", "ai-usage"]).await;
    for pause in [Duration::ZERO, Duration::from_millis(2200)] {
        tokio::time::sleep(pause).await;
        socket.send(json!({"type":"ping"})).await;
        hidden_pong(&mut socket).await;
    }
    presence(&mut socket, true, None).await;
    let foreground = socket.wait("resync").await;
    resync(&foreground, &owner, &["system", "usage"], true);
    assert_eq!(foreground["usage"], usage);
    subscribe(&mut socket, &[]).await;
    socket.send(json!({"type":"ping"})).await;
    assert_eq!(socket.read().await, json!({"type":"pong"}));
    sqlx::query("INSERT INTO live_events(topic) VALUES('ai-usage')")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        names(&socket.wait("events").await),
        ["type", "accountId", "events", "cursor"]
            .into_iter()
            .collect()
    );
    drop(socket);

    let mut socket = app.live(&other).await;
    welcome(&mut socket, &other, 0, true).await;
    subscribe(&mut socket, &["system", "ai-usage"]).await;
    let panel = socket.wait("events").await;
    assert_eq!(panel["accountId"], other.id);
    assert_eq!(panel["system"], system);
    assert_eq!(
        elements(&panel["usage"])
            .iter()
            .map(|row| string(&row["model"]))
            .collect::<Vec<_>>(),
        ["other-tenant-usage"]
    );
    drop(socket);
    sqlx::raw_sql("WITH RECURSIVE seq(id) AS (SELECT 1000 UNION ALL SELECT id+1 FROM seq WHERE id<1150)
        INSERT INTO folders(id,account_id,path,name,selectable)
        SELECT id,1,id||hex(zeroblob(250)),id||hex(zeroblob(250)),1 FROM seq;
        INSERT INTO ai_requests(purpose,provider,model,duration_ms,items,ok,created_at) VALUES('embed','ollama',hex(zeroblob(35000)),2,1,1,unixepoch()*1000);")
        .execute(&db).await.unwrap();
    let index = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    welcome(&mut socket, &owner, index, false).await;
    subscribe(&mut socket, &["system", "ai-usage"]).await;
    let panel = socket.wait("events").await;
    assert_eq!(
        names(&panel),
        ["type", "accountId", "events", "cursor", "system"]
            .into_iter()
            .collect()
    );
    assert_eq!(panel["events"], json!([]));
    assert_eq!(panel["cursor"], index);
    sqlx::query("INSERT INTO live_events(topic) VALUES('mail')")
        .execute(&db)
        .await
        .unwrap();
    let fallback = socket.wait("events").await;
    assert_eq!(
        names(&fallback),
        ["type", "accountId", "events", "cursor"]
            .into_iter()
            .collect()
    );
    assert!(fallback["cursor"].as_i64().unwrap() > index);
    assert_eq!(fallback["events"][0]["topic"], "mail");
    drop(socket);
    sqlx::raw_sql("DELETE FROM folders WHERE id>=1000; DELETE FROM ai_requests WHERE length(model)>500;
        INSERT INTO configuration(key,value,updated_at) VALUES('calendar.syncIntervalMinutes',json_quote('invalid'),0);").execute(&db).await.unwrap();
    let index = cursor(&db).await;
    let mut socket = app.live(&owner).await;
    welcome(&mut socket, &owner, index, false).await;
    subscribe(&mut socket, &["system"]).await;
    let panel = socket.wait("events").await;
    assert_eq!(panel["system"], system);
    assert_eq!(panel["cursor"], index);
    assert_eq!(
        names(&panel),
        ["type", "accountId", "events", "cursor", "system"]
            .into_iter()
            .collect()
    );
}
