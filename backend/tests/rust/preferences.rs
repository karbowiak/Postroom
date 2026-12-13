use reqwest::{Method, header};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    openapi::{elements, members, names, resolve, strings},
    support::{App, Live, User, response, string},
};

const READING: &str = "/api/configuration/mail/reading";
const APPEARANCE: &str = "/api/configuration/appearance";

async fn cursor(db: &SqlitePool) -> i64 {
    sqlx::query_scalar("SELECT coalesce(max(id), 0) FROM live_events")
        .fetch_one(db)
        .await
        .unwrap()
}

async fn user_databases(app: &App, owner: &User, tenant: &User) -> (SqlitePool, SqlitePool) {
    for user in [owner, tenant] {
        app.get("/api/messages", Some(user), 200).await;
    }
    (app.db(Some(owner)).await, app.db(Some(tenant)).await)
}

async fn watch(app: &App, user: &User, before: i64) -> Live {
    let mut socket = app.live(user).await;
    assert_eq!(
        socket.read().await,
        json!({"type": "ready", "cursor": before})
    );
    assert_eq!(socket.read().await["type"], "resync");
    socket
}

async fn invalidation(socket: &mut Live, user: &User, db: &SqlitePool, before: i64) {
    let event = socket.wait("events").await;
    assert_eq!(event["accountId"], user.id);
    let [change] = elements(&event["events"]) else {
        panic!("expected one settings invalidation: {event}");
    };
    assert_eq!(change["topic"], "settings");
    assert_eq!(change["payload"], json!({}));
    assert!(change["id"].as_i64().unwrap() > before);
    assert_eq!(change["id"], event["cursor"]);
    assert_eq!(change["id"], cursor(db).await);
}

async fn reject_settings_event(db: &SqlitePool) {
    sqlx::query(
        "CREATE TRIGGER reject_settings_event BEFORE INSERT ON live_events
        WHEN new.topic='settings' BEGIN SELECT RAISE(ABORT,'synthetic invalidation failure'); END",
    )
    .execute(db)
    .await
    .unwrap();
}

async fn allow_settings_event(db: &SqlitePool) {
    sqlx::query("DROP TRIGGER reject_settings_event")
        .execute(db)
        .await
        .unwrap();
}

fn model<'a>(spec: &'a Value, container: &'a Value) -> &'a Value {
    resolve(spec, &container["content"]["application/json"]["schema"])
}

fn expect_names(value: &Value, expected: &[&str]) {
    assert_eq!(names(value), expected.iter().copied().collect());
}

fn expect_strings(value: &Value, expected: &[&str]) {
    assert_eq!(strings(value), expected.iter().copied().collect());
}

fn reading_contract(spec: &Value) {
    let path = &spec["paths"][READING];
    for method in ["get", "patch"] {
        let operation = &path[method];
        assert_eq!(operation["security"], json!([{"session":[]}]));
        let response = model(spec, &operation["responses"]["200"]);
        expect_names(&response["properties"], &["markReadDelay"]);
        let delay = &response["properties"]["markReadDelay"];
        assert_eq!(delay["minimum"], 0);
        assert_eq!(delay["maximum"], 300);
    }
    assert_eq!(path["patch"]["requestBody"]["required"], true);
}

async fn change_reading(app: &App, user: &User, data: Value, status: u16) -> Value {
    app.write(Method::PATCH, READING, Some(user), data, status)
        .await
}

#[tokio::test]
async fn mail_reading_settings() {
    let mut app = App::new();
    app.start("--http-only").await;
    reading_contract(&app.get("/openapi.json", None, 200).await);
    app.get(READING, None, 401).await;
    app.write(
        Method::PATCH,
        READING,
        None,
        json!({"markReadDelay": 0}),
        401,
    )
    .await;
    let (owner, tenant) = app.users().await;
    let (owner_db, tenant_db) = user_databases(&app, &owner, &tenant).await;
    // The Inbox layout was once a reading preference; a stored choice is left unread.
    sqlx::query("INSERT INTO configuration(key,value) VALUES('mail.reading.layout','\"cards\"')")
        .execute(&tenant_db)
        .await
        .unwrap();
    let default = json!({"markReadDelay": 3});
    assert_eq!(app.get(READING, Some(&owner), 200).await, default);
    assert_eq!(app.get(READING, Some(&tenant), 200).await, default);
    let before = cursor(&owner_db).await;
    let tenant_before = cursor(&tenant_db).await;
    let mut ws = watch(&app, &owner, before).await;
    for delay in [json!(0), json!(300), Value::Null] {
        let settings = json!({"markReadDelay": delay});
        assert_eq!(
            change_reading(&app, &owner, json!({"markReadDelay":delay}), 200).await,
            settings
        );
        assert_eq!(app.get(READING, Some(&owner), 200).await, settings);
        if delay == 0 {
            invalidation(&mut ws, &owner, &owner_db, before).await;
        }
    }
    drop(ws);
    assert_eq!(app.get(READING, Some(&tenant), 200).await, default);
    assert_eq!(cursor(&tenant_db).await, tenant_before);

    let before = cursor(&owner_db).await;
    let invalid = [
        json!({"layout":"cards"}),
        json!([]),
        json!([null]),
        json!([3]),
        json!(true),
        json!({"markReadDelay": null, "extra": true}),
    ];
    let values = [
        json!(-1),
        json!(301),
        json!(1.5),
        json!(3.0),
        json!("3"),
        json!(false),
    ];
    for problem in invalid.into_iter().chain(
        values
            .into_iter()
            .map(|delay| json!({"markReadDelay": delay})),
    ) {
        assert!(change_reading(&app, &owner, problem, 400).await["message"].is_string());
    }
    for raw in [
        r#"{"markReadDelay":"#,
        "null",
        r#"{"markReadDelay":3,"markReadDelay":null}"#,
        r#"{"markReadDelay":18446744073709551616}"#,
    ] {
        let problem: Value = response(
            app.mutation(Method::PATCH, READING, Some(&owner))
                .header(header::CONTENT_TYPE, "application/json")
                .body(raw),
            400,
        )
        .await
        .json()
        .await
        .unwrap();
        assert!(problem["message"].is_string());
    }
    response(app.mutation(Method::PATCH, READING, Some(&owner)), 400).await;
    response(
        app.request(Method::PATCH, READING)
            .header(header::COOKIE, &owner.cookie)
            .json(&default),
        403,
    )
    .await;
    let unset = json!({"markReadDelay": null});
    assert_eq!(change_reading(&app, &owner, json!({}), 200).await, unset);
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT key FROM configuration WHERE key GLOB 'mail.reading.*' ORDER BY key",
    )
    .fetch_all(&owner_db)
    .await
    .unwrap();
    assert_eq!(keys, ["mail.reading.markReadDelay"]);
    assert_eq!(app.get(READING, Some(&owner), 200).await, unset);
    assert_eq!(cursor(&owner_db).await, before);
    reject_settings_event(&owner_db).await;
    change_reading(&app, &owner, json!({"markReadDelay": 10}), 500).await;
    assert_eq!(app.get(READING, Some(&owner), 200).await, unset);
    assert_eq!(cursor(&owner_db).await, before);
    allow_settings_event(&owner_db).await;

    let longest = json!({"markReadDelay": 300});
    assert_eq!(
        change_reading(&app, &tenant, longest.clone(), 200).await,
        longest
    );
    assert_eq!(app.get(READING, Some(&tenant), 200).await, longest);
    assert_eq!(app.get(READING, Some(&owner), 200).await, unset);
    assert_eq!(cursor(&owner_db).await, before);
    app.stop().await;
    app.start("--http-only").await;
    assert_eq!(app.get(READING, Some(&owner), 200).await, unset);
    assert_eq!(app.get(READING, Some(&tenant), 200).await, longest);
}

fn appearance_contract(spec: &Value, defaults: &Value) {
    let paths = &spec["paths"][APPEARANCE];
    let settings = |method: &str| {
        let operation = &paths[method];
        let id = if method == "get" {
            "getConfigurationAppearance"
        } else {
            "patchConfigurationAppearance"
        };
        assert_eq!(operation["operationId"], id);
        assert_eq!(operation["security"], json!([{"session": []}]));
        let response = model(spec, &operation["responses"]["200"]);
        assert_eq!(response["type"], "object");
        let schema = response;
        assert_eq!(schema["type"], "object");
        assert_eq!(names(&schema["properties"]), names(defaults));
        &schema["properties"]
    };
    let properties = settings("get");
    assert_eq!(settings("patch"), properties);
    for method in ["get", "patch"] {
        for status in ["200", "401", "500"] {
            assert!(paths[method]["responses"][status].is_object());
        }
    }
    let body = &paths["patch"]["requestBody"];
    assert_eq!(body["required"], true);
    let request = resolve(spec, &model(spec, body)["allOf"][0]);
    assert_eq!(request["type"], "object");
    assert!(elements(&request["required"]).is_empty());
    assert_eq!(&request["properties"], properties);
    for (name, value) in members(defaults) {
        assert_eq!(properties[name].get("default"), Some(value), "{name}");
    }
    for (name, options) in [
        (
            "schemeDark",
            "postroom-dark midnight catppuccin-mocha catppuccin-macchiato catppuccin-frappe tokyo-night tokyo-storm tokyo-moon nord-dark rose-pine rose-pine-moon gruvbox-dark dracula solarized-dark everforest-dark kanagawa-wave github-dark",
        ),
        (
            "schemeLight",
            "postroom-light catppuccin-latte tokyo-day nord-light rose-pine-dawn gruvbox-light alucard solarized-light everforest-light kanagawa-lotus github-light",
        ),
        (
            "accent",
            "emerald teal cyan sky blue indigo violet fuchsia pink rose orange amber scheme custom",
        ),
        ("scale", "small default large larger"),
        (
            "readingFont",
            "interface literata source-serif newsreader atkinson mono",
        ),
        ("density", "comfortable compact"),
        ("corners", "rounded soft square"),
        (
            "font",
            "public-sans inter geist atkinson ibm-plex manrope nunito system",
        ),
        ("depth", "elevated flat"),
        ("motion", "full reduced"),
    ] {
        let option = resolve(spec, &properties[name]["allOf"][0]);
        assert_eq!(option["type"], "string");
        assert_eq!(
            strings(&option["enum"]),
            options.split_whitespace().collect()
        );
    }
    let color = &properties["accentCustom"];
    expect_strings(&color["type"], &["string", "null"]);
    assert_eq!(color["pattern"], "^#[0-9a-fA-F]{6}$");
    for (name, min, max) in [("readingSize", 13, 20), ("glow", 0, 100)] {
        assert_eq!(properties[name]["type"], "integer");
        assert_eq!(properties[name]["minimum"], min);
        assert_eq!(properties[name]["maximum"], max);
    }
}

async fn appearance(app: &App, user: &User) -> Value {
    app.get(APPEARANCE, Some(user), 200).await
}

async fn stored_appearance(db: &SqlitePool) -> Value {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT substr(key,12),value FROM configuration WHERE key GLOB 'appearance.*'",
    )
    .fetch_all(db)
    .await
    .unwrap();
    Value::Object(
        rows.into_iter()
            .map(|(key, value)| (key, serde_json::from_str(&value).unwrap()))
            .collect(),
    )
}

#[tokio::test]
async fn appearance_settings() {
    let mut app = App::new();
    app.start("--http-only").await;
    let defaults = json!({
        "schemeDark": "postroom-dark", "schemeLight": "postroom-light", "accent": "scheme", "accentCustom": null,
        "scale": "default", "readingSize": 15, "readingFont": "interface", "density": "comfortable",
        "corners": "rounded", "font": "public-sans", "depth": "elevated", "glow": 60, "motion": "full"
    });
    appearance_contract(&app.get("/openapi.json", None, 200).await, &defaults);
    app.get(APPEARANCE, None, 401).await;
    app.write(Method::PATCH, APPEARANCE, None, json!({}), 401)
        .await;
    let (owner, tenant) = app.users().await;
    for user in [&owner, &tenant] {
        assert_eq!(appearance(&app, user).await, defaults);
    }
    let (owner_db, tenant_db) = (app.db(Some(&owner)).await, app.db(Some(&tenant)).await);
    let custom = json!({
        "schemeDark": "midnight", "schemeLight": "catppuccin-latte", "accent": "custom", "accentCustom": "#Ab12Cd",
        "scale": "larger", "readingSize": 20, "readingFont": "source-serif", "density": "compact",
        "corners": "square", "font": "ibm-plex", "depth": "flat", "glow": 0, "motion": "reduced"
    });
    let before = cursor(&owner_db).await;
    let tenant_before = cursor(&tenant_db).await;
    assert_eq!(
        app.write(Method::PATCH, APPEARANCE, Some(&owner), custom.clone(), 200)
            .await,
        custom
    );
    let topics: Vec<String> =
        sqlx::query_scalar("SELECT topic FROM live_events WHERE id>? ORDER BY id")
            .bind(before)
            .fetch_all(&owner_db)
            .await
            .unwrap();
    assert_eq!(topics, ["settings"]);
    assert_eq!(appearance(&app, &owner).await, custom);
    assert_eq!(stored_appearance(&owner_db).await, custom);
    assert_eq!(cursor(&tenant_db).await, tenant_before);
    assert_eq!(appearance(&app, &tenant).await, defaults);

    let before = cursor(&owner_db).await;
    let invalid: Value = serde_json::from_str(r##"[
        [], "invalid", {"unknown":true}, {"readingSize":null}, {"schemeDark":"postroom-light"}, {"schemeLight":"midnight"},
        {"schemeDark":"unknown"}, {"accent":"unknown"},  {"accent":"custom","accentCustom":null},
        {"accent":"custom","accentCustom":"#abc"}, {"accent":"scheme","accentCustom":"#xyz123"},
        {"scale":"medium"}, {"font":"serif"}, {"readingFont":"sans"}, {"readingSize":12}, {"readingSize":21},
        {"readingSize":15.5}, {"density":"large"}, {"corners":"round"}, {"depth":"low"},
        {"glow":-1}, {"glow":101}, {"glow":true}, {"motion":"off"}
    ]"##).unwrap();
    for body in elements(&invalid)
        .iter()
        .cloned()
        .chain([json!([defaults])])
    {
        assert!(
            !string(
                &app.write(Method::PATCH, APPEARANCE, Some(&owner), body, 400)
                    .await["message"]
            )
            .is_empty()
        );
    }
    response(
        app.request(Method::PATCH, APPEARANCE)
            .header(header::COOKIE, &owner.cookie)
            .json(&json!({"accent":"teal"})),
        403,
    )
    .await;
    assert_eq!(appearance(&app, &owner).await, custom);
    assert_eq!(cursor(&owner_db).await, before);
    reject_settings_event(&owner_db).await;
    app.write(
        Method::PATCH,
        APPEARANCE,
        Some(&owner),
        json!({"accent":"teal"}),
        500,
    )
    .await;
    assert_eq!(stored_appearance(&owner_db).await, custom);
    assert_eq!(cursor(&owner_db).await, before);
    allow_settings_event(&owner_db).await;

    assert_eq!(
        app.write(
            Method::PATCH,
            APPEARANCE,
            Some(&tenant),
            custom.clone(),
            200
        )
        .await,
        custom
    );
    let mut preset = custom.clone();
    for (name, value) in
        members(&json!({"accent":"violet","accentCustom":"#123456","readingSize":13,"glow":100}))
    {
        preset[name] = value.clone();
    }
    let saved = app
        .write(
            Method::PATCH,
            APPEARANCE,
            Some(&tenant),
            json!({"accent":"violet","accentCustom":"#123456","readingSize":13.0,"glow":100.0}),
            200,
        )
        .await;
    assert_eq!(saved, preset);
    assert!(saved["readingSize"].is_i64() && saved["glow"].is_i64());
    app.stop().await;
    app.start("--http-only").await;
    assert_eq!(appearance(&app, &owner).await, custom);
    assert_eq!(appearance(&app, &tenant).await, preset);
    assert_eq!(
        app.write(Method::PATCH, APPEARANCE, Some(&owner), json!({}), 200)
            .await,
        custom
    );
    assert_eq!(appearance(&app, &tenant).await, preset);

    assert_eq!(
        app.write(
            Method::PATCH,
            APPEARANCE,
            Some(&owner),
            defaults.clone(),
            200
        )
        .await,
        defaults
    );
    assert_eq!(stored_appearance(&owner_db).await, defaults);
}
