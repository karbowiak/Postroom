use crate::{
    imap_http::{ACCOUNTS, provider_env},
    provider::Peer,
    support::{App, response},
};
use reqwest::Method;
use serde_json::{Value, json};

#[tokio::test]
async fn connected_accounts_group_and_ungroup_without_touching_cached_data() {
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.get(ACCOUNTS, None, 401).await;
    assert_eq!(app.get(ACCOUNTS, Some(&owner), 200).await, json!([]));
    let group = |label: &str| json!({"type":"group","label":label});
    for invalid in [
        group(" "),
        group(&"a".repeat(101)),
        json!({"type":"invalid","label":"Invalid"}),
        json!({"type":"group","label":"Nested","parentId":1}),
    ] {
        app.write(Method::POST, ACCOUNTS, Some(&owner), invalid, 400)
            .await;
    }
    let created = app
        .write(Method::POST, ACCOUNTS, Some(&owner), group(" Work "), 200)
        .await;
    assert_eq!(created["label"], "Work");
    assert_eq!(created["children"], json!([]));
    assert_eq!(created["id"], 1);
    let path = "/api/accounts/1";
    app.write(Method::PUT, path, Some(&other), group("Other"), 404)
        .await;
    response(app.mutation(Method::DELETE, path, Some(&other)), 404).await;
    assert_eq!(app.get(ACCOUNTS, Some(&other), 200).await, json!([]));
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql("INSERT INTO accounts(type,label,email,host,port,security,username) VALUES
        ('mail','Mail','reader@example.test','mail.example.test',993,'tls','reader');
        INSERT INTO folders(account_id,path,name) VALUES (2,'INBOX','Inbox'),(2,'Store','Store'),(2,'Archive','Archive');
        INSERT INTO messages(identity,size) VALUES('fixture',1);
        INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES(1,1,1,1);
        INSERT INTO configuration(key,value) VALUES ('mail.compose.defaultAccount','2');")
        .execute(&db).await.unwrap();
    let mail = |parent: Value| {
        json!({"type":"mail","label":"Mail","parentId":parent,
        "email":"reader@example.test","imap":{"host":"mail.example.test","port":993,"security":"tls","username":"reader"},
        "folders":{"archive":"Store"},"keywordMirroring":true})
    };
    for invalid in [2, 99] {
        app.write(
            Method::PUT,
            "/api/accounts/2",
            Some(&owner),
            mail(json!(invalid)),
            400,
        )
        .await;
    }
    let child = app
        .write(
            Method::PUT,
            "/api/accounts/2",
            Some(&owner),
            mail(json!(1)),
            200,
        )
        .await;
    assert_eq!(child["generation"], 1);
    assert_eq!(child["keywordMirroring"], true);
    let renamed = app
        .write(Method::PUT, path, Some(&owner), group("Renamed"), 200)
        .await;
    assert_eq!(renamed["children"], json!([child]));
    assert_eq!(app.get(ACCOUNTS, Some(&owner), 200).await, json!([renamed]));
    let effective: Vec<String> = sqlx::query_scalar(
        "SELECT path FROM folders WHERE role='archive' AND role_override='archive'",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(effective, ["Store"]);
    app.write(
        Method::PUT,
        "/api/accounts/2",
        Some(&owner),
        mail(Value::Null),
        200,
    )
    .await;
    response(app.mutation(Method::DELETE, path, Some(&owner)), 200).await;
    let listed = app.get(ACCOUNTS, Some(&owner), 200).await;
    assert_eq!(listed[0]["id"], 2);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM placements")
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );
    response(
        app.mutation(Method::DELETE, "/api/accounts/2", Some(&owner)),
        200,
    )
    .await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM configuration WHERE key='mail.compose.defaultAccount'"
        )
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

#[tokio::test]
async fn connected_account_preset_catalogue_http_contract() {
    let mut app = App::new();
    app.start("--http-only").await;
    let user = app.register("catalogue").await;
    let spec = app.get("/openapi.json", None, 200).await;
    for (path, methods) in [
        (ACCOUNTS, &["get", "post"][..]),
        ("/api/accounts/{id}", &["put", "delete"]),
        ("/api/accounts/{id}/sync", &["post"]),
        ("/api/accounts/{id}/test", &["post"]),
        ("/api/accounts/presets", &["get", "post"]),
    ] {
        for method in methods {
            let op = &spec["paths"][path][*method];
            assert_eq!(op["security"], json!([{"session":[]}]));
            assert!(op["responses"]["401"].is_object());
            assert!(op["responses"]["200"].is_object());
            assert!(op["operationId"].is_string());
        }
    }
    let path = "/api/accounts/presets";
    app.get(path, None, 401).await;
    let catalogue = app.get(path, Some(&user), 200).await;
    assert_eq!(catalogue.as_array().unwrap().len(), 4);
    assert_eq!(
        catalogue[0]["services"],
        json!(["mail", "calendars", "contacts"])
    );
    assert_eq!(catalogue[2]["services"], json!(["mail"]));
    for services in [json!([]), json!(["contacts"]), json!(["mail", "mail"])] {
        app.write(Method::POST,path,Some(&user),json!({"provider":"gmail","email":"reader@example.test","password":"fixture","services":services}),400).await;
    }
    assert_eq!(app.get(ACCOUNTS, Some(&user), 200).await, json!([]));
}

#[tokio::test]
async fn dav_discovery_creates_managed_nextcloud_children_and_standalone_logins() {
    use axum::{http::StatusCode, response::IntoResponse};
    let peer = Peer::http(|request| async move {
        assert_eq!(request.method.as_str(),"PROPFIND");
        let path=request.uri.path();
        let properties=match path {
            "/remote.php/dav/" | "/dav/" => r#"<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/contacts/</d:href></a:addressbook-home-set>"#,
            "/cal/"|"/contacts/"=>"<d:resourcetype><d:collection/></d:resourcetype>",
            _=>return StatusCode::NOT_FOUND.into_response(),
        };
        (StatusCode::MULTI_STATUS, [("content-type","application/xml")],format!(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav"><d:response><d:href>{path}</d:href><d:propstat><d:prop>{properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#)).into_response()
    }).await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let user = app.register("dav").await;
    let make = |kind: &str, url: String| json!({"type":kind,"label":"Team","url":url,"username":"team","password":"fixture","syncIntervalSeconds":300});
    let mut input = make("nextcloud", peer.origin());
    let cloud = app
        .write(Method::POST, ACCOUNTS, Some(&user), input.clone(), 200)
        .await;
    assert_eq!(cloud["children"][0]["type"], "caldav");
    assert_eq!(cloud["children"][1]["type"], "carddav");
    assert_eq!(cloud["children"][1]["parentId"], cloud["id"]);
    assert!(!cloud.to_string().contains("fixture"));
    response(
        app.mutation(Method::DELETE, "/api/accounts/2", Some(&user)),
        409,
    )
    .await;
    app.write(
        Method::POST,
        "/api/accounts/1/test",
        Some(&user),
        json!({}),
        200,
    )
    .await;
    input["password"] = json!("rotated");
    let changed = app
        .write(Method::PUT, "/api/accounts/1", Some(&user), input, 200)
        .await;
    assert_eq!(changed["generation"], 2);
    for child in changed["children"].as_array().unwrap() {
        assert_eq!(child["generation"], 2);
        assert!(child["url"].as_str().unwrap().ends_with("/remote.php/dav/"));
    }
    response(
        app.mutation(Method::DELETE, "/api/accounts/1", Some(&user)),
        200,
    )
    .await;
    assert_eq!(app.get(ACCOUNTS, Some(&user), 200).await, json!([]));
    for kind in ["caldav", "carddav"] {
        let created = app
            .write(
                Method::POST,
                ACCOUNTS,
                Some(&user),
                make(kind, format!("{}/dav/", peer.origin())),
                200,
            )
            .await;
        assert_eq!(created["type"], kind);
        assert!(created["parentId"].is_null());
    }
    peer.assert_running();
}
