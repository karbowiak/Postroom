use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    dav::{ORIGINAL, PASSWORD, row},
    dav_remote::{CAL, NC, escape, parse_xml, register, tls_http, tls_origin},
    dav_writes::id,
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    nextcloud_peer::{
        CALENDAR, DAV, DETAIL, HOME, Nextcloud, OBJECTS, PRINCIPAL, RESTORE, ROOT, SITE, link,
        linked, nc_xml, origin,
    },
    openapi::{elements, strings},
    provider::{HttpRequest, Peer},
    support::{App, Process, eventually, string},
};

const LIST: &str = "calendar_trash";
const RESTORE_TOOL: &str = "calendar_trash_restore";
const TAG: &str = "\"reviewed-version\"";

struct Trash {
    remote: Nextcloud,
    deleted: BTreeMap<String, (String, String)>,
    report_mode: &'static str,
    restore_mode: &'static str,
    href: Option<String>,
    advertise: bool,
    name: String,
}

impl Default for Trash {
    fn default() -> Self {
        Self {
            remote: Nextcloud::default(),
            deleted: BTreeMap::new(),
            report_mode: "",
            restore_mode: "",
            href: None,
            advertise: true,
            name: "Fixture & deleted".into(),
        }
    }
}

impl Trash {
    fn add(&mut self, item: &str, tag: &str) {
        self.deleted.insert(
            item.into(),
            (
                tag.into(),
                ORIGINAL.replace("UID:planning", &format!("UID:fixture-{item}")),
            ),
        );
    }

    fn reply(&mut self, request: HttpRequest) -> Option<Response> {
        if !self.remote.authorize(&request) {
            return Some(StatusCode::UNAUTHORIZED.into_response());
        }
        let path = request.uri.path();
        let method = request.method.as_str();
        let response = match (method, path) {
            ("REPORT", OBJECTS) => {
                assert_eq!(request.headers["depth"], "1");
                let root = parse_xml(&request.body);
                assert!(root.is(CAL, "calendar-query"));
                assert_eq!(
                    root.child(CAL, "filter").child(CAL, "comp-filter").attrs,
                    [("name".into(), "VCALENDAR".into())].into()
                );
                let props = &root.child(DAV, "prop").children;
                assert_eq!(
                    props
                        .iter()
                        .map(|node| (node.ns.as_str(), node.name.as_str()))
                        .collect::<BTreeSet<_>>(),
                    [
                        (DAV, "getetag"),
                        (DAV, "displayname"),
                        (NC, "deleted-at"),
                        (NC, "calendar-uri")
                    ]
                    .into()
                );
                match self.report_mode{
                    "unsupported"=>(StatusCode::METHOD_NOT_ALLOWED,DETAIL).into_response(),
                    "large"=>(StatusCode::MULTI_STATUS,[(header::CONTENT_LENGTH,"4194305")]).into_response(),
                    _=>nc_xml(self.deleted.iter().map(|(id,(version,_))|{
                        let path=self.href.clone().unwrap_or_else(||format!("{OBJECTS}/{id}"));
                        row(&escape(&path),&format!("<d:getetag>{}</d:getetag><d:displayname>{}</d:displayname><n:deleted-at>2026-12-08T10:00:00+01:00</n:deleted-at><n:calendar-uri>personal</n:calendar-uri>",escape(version),escape(&self.name)))
                    }))
                }
            }
            ("HEAD", _) if path.starts_with(OBJECTS) => {
                let item = path.strip_prefix(&format!("{OBJECTS}/")).unwrap();
                self.deleted.get(item).map_or_else(
                    || StatusCode::NOT_FOUND.into_response(),
                    |(version, _)| ([(header::ETAG, version.clone())], ()).into_response(),
                )
            }
            ("MOVE", _) if path.starts_with(OBJECTS) => {
                let item = path.strip_prefix(&format!("{OBJECTS}/")).unwrap();
                assert_eq!(
                    request.headers["Destination"],
                    format!("{}{RESTORE}{item}", origin(&request))
                );
                assert_eq!(request.headers["Overwrite"], "F");
                assert!(!request.headers.contains_key(header::IF_NONE_MATCH));
                let (version, _) = self.deleted.get_mut(item).unwrap();
                if self.restore_mode == "concurrent-change" {
                    *version = "\"newer-version\"".into();
                }
                let destination = format!("{CALENDAR}{item}");
                if request.headers[header::IF_MATCH] != *version
                    || self.restore_mode == "precondition"
                {
                    (StatusCode::PRECONDITION_FAILED, DETAIL).into_response()
                } else if self.remote.objects.contains_key(&destination) {
                    (StatusCode::FORBIDDEN, DETAIL).into_response()
                } else {
                    match self.restore_mode {
                        "unimplemented" => (StatusCode::NOT_IMPLEMENTED, DETAIL).into_response(),
                        "multi-status" => nc_xml([row(path, "<d:getetag/>")]),
                        "still-deleted" => StatusCode::CREATED.into_response(),
                        _ => {
                            self.remote
                                .objects
                                .insert(destination, self.deleted.remove(item).unwrap());
                            if self.restore_mode == "lost" {
                                return None;
                            }
                            StatusCode::CREATED.into_response()
                        }
                    }
                }
            }
            _ => self.remote.ordinary(
                &request,
                if self.advertise {
                    "1, calendar-access, nc-calendar-trashbin"
                } else {
                    "1, calendar-access"
                },
            ),
        };
        Some(response)
    }
}

async fn peer(state: &Arc<Mutex<Trash>>) -> Peer {
    let state = state.clone();
    tls_http(move |request| {
        let state = state.clone();
        async move { state.lock().unwrap().reply(request) }
    })
    .await
}

async fn data(app: &App, token: &str, name: &str, args: Value) -> Value {
    let reply = tool(app, token, name, args).await;
    assert!(!reply.to_string().contains(PASSWORD));
    assert!(!reply.to_string().contains(DETAIL));
    reply
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{reply}"))
        .clone()
}

fn restore(account: i64, item: &str, tag: &str) -> Value {
    json!({"accountId":account,"item":item,"etag":tag})
}

#[tokio::test]
async fn mcp_calendar_trash_lists_and_restores_versioned_items_on_the_linked_provider() {
    let first = Arc::new(Mutex::new(Trash::default()));
    let second = Arc::new(Mutex::new(Trash::default()));
    let a = peer(&first).await;
    let b = peer(&second).await;
    let a_url = tls_origin(&a);
    let b_url = tls_origin(&b);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let writer = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let outside_reader = oauth_access(&app, &other, &client, &["calendar.read"]).await;
    let outside_writer = oauth_access(&app, &other, &client, &["calendar.write"]).await;
    let spec = app.get("/openapi.json", None, 200).await;
    let contracts = &spec["components"]["schemas"]["ToolCallParams"]["oneOf"];
    for (token, name, opposite, scope, model) in [
        (
            &reader,
            LIST,
            RESTORE_TOOL,
            "calendar.read",
            "CalendarTrashRequest",
        ),
        (
            &writer,
            RESTORE_TOOL,
            LIST,
            "calendar.write",
            "CalendarTrashRestoreRequest",
        ),
    ] {
        let schema = listing(&app, token).await;
        assert!(!schema.contains_key(opposite));
        assert_eq!(schema[name]["_meta"]["postroom/scope"], scope);
        assert_eq!(schema[name]["annotations"]["readOnlyHint"], name == LIST);
        assert_eq!(schema[name]["annotations"]["openWorldHint"], true);
        assert_eq!(schema[name]["inputSchema"]["additionalProperties"], false);
        let denied = tool(&app, token, opposite, json!({})).await;
        assert_eq!(denied["isError"], true);
        assert!(denied.to_string().contains("Reauthorize"));
        let public = elements(contracts)
            .iter()
            .find(|v| v["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            public["properties"]["arguments"]["$ref"],
            format!("#/components/schemas/{model}")
        );
    }
    let schema = &listing(&app, &writer).await[RESTORE_TOOL]["inputSchema"];
    assert_eq!(strings(&schema["required"]), ["item", "etag"].into());
    assert_eq!(
        schema["properties"]["item"]["pattern"],
        r"^[1-9][0-9]{0,18}\.ics$"
    );
    assert_eq!(schema["properties"]["etag"]["maxLength"], 512);
    let schema = &listing(&app, &reader).await[LIST]["outputSchema"];
    let available = elements(&schema["oneOf"])
        .iter()
        .find(|v| v["properties"]["state"]["const"] == "available")
        .unwrap();
    assert_eq!(available["properties"]["items"]["maxItems"], 100);
    assert!(
        schema["$defs"]["CalendarTrashItem"]["properties"]
            .get("untrustedMetadata")
            .is_some()
    );
    let generic = register(&app, &owner, "caldav", &format!("{a_url}{ROOT}")).await;
    assert_eq!(
        data(&app, &reader, LIST, json!({})).await["reason"],
        "no-linked-calendar"
    );
    assert_eq!(
        data(
            &app,
            &writer,
            RESTORE_TOOL,
            json!({"item":"1.ics","etag":TAG})
        )
        .await["state"],
        "unavailable"
    );
    assert!(first.lock().unwrap().remote.calls.is_empty());
    let primary = link(&app, &owner, &a_url).await;
    let account = id(&primary);
    let svc = linked(&primary, "caldav");
    assert_eq!(
        data(&app, &reader, LIST, json!({})).await,
        json!({"state":"available","accountId":account,"items":[],"nextOffset":null})
    );
    let second_account = id(&link(&app, &owner, &b_url).await);
    let db = app.db(Some(&owner)).await;
    let card_only: i64 = sqlx::query_scalar(
        "INSERT INTO accounts(type,label,url) VALUES('nextcloud','Contacts only',?) RETURNING id",
    )
    .bind(format!("{b_url}{SITE}"))
    .fetch_one(&db)
    .await
    .unwrap();
    sqlx::query("UPDATE accounts SET parent_id=? WHERE parent_id=? AND type='carddav'")
        .bind(card_only)
        .bind(second_account)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT OR REPLACE INTO configuration(key,value) VALUES('calendar.syncIntervalMinutes','0')")
        .execute(&db)
        .await
        .unwrap();
    let before = first.lock().unwrap().remote.calls.len();
    for (token, name, args) in [
        (&reader, LIST, json!({})),
        (&writer, RESTORE_TOOL, json!({"item":"1.ics","etag":TAG})),
        (&outside_reader, LIST, json!({"accountId":account})),
        (
            &outside_writer,
            RESTORE_TOOL,
            restore(account, "1.ics", TAG),
        ),
        (&reader, LIST, json!({"accountId":card_only})),
        (&writer, RESTORE_TOOL, restore(card_only, "1.ics", TAG)),
        (
            &writer,
            RESTORE_TOOL,
            crate::dav_remote::changed(
                &restore(account, "1.ics", TAG),
                json!({"destination":"elsewhere"}),
            ),
        ),
        (&reader, LIST, json!({"limit":101})),
    ] {
        invalid(&app, token, name, args).await;
    }
    for item in [
        "../1.ics",
        "1.ics/2.ics",
        "https://example.test/1.ics",
        "%31.ics",
        "1.ics?x",
        "0.ics",
        "01.ics",
        "1.ICS",
        "９.ics",
        "9223372036854775808.ics",
    ] {
        invalid(&app, &writer, RESTORE_TOOL, restore(account, item, TAG)).await;
    }
    for tag in ["W/\"weak\"", "*", "\"one\", \"two\"", "\"injected\r\n\""] {
        invalid(&app, &writer, RESTORE_TOOL, restore(account, "1.ics", tag)).await;
    }
    assert_eq!(first.lock().unwrap().remote.calls.len(), before);
    let no_calls = second.lock().unwrap().remote.calls.len();
    first.lock().unwrap().remote.home = Some(format!("{b_url}{HOME}"));
    invalid(&app, &reader, LIST, json!({"accountId":account})).await;
    invalid(&app, &writer, RESTORE_TOOL, restore(account, "1.ics", TAG)).await;
    assert_eq!(second.lock().unwrap().remote.calls.len(), no_calls);
    for home in [format!("{ROOT}elsewhere/calendar/"), format!("{HOME}/")] {
        first.lock().unwrap().remote.home = Some(home);
        assert_eq!(
            data(&app, &reader, LIST, json!({"accountId":account})).await["reason"],
            "calendar-home-unavailable"
        );
        assert_eq!(
            data(&app, &writer, RESTORE_TOOL, restore(account, "1.ics", TAG)).await["state"],
            "unavailable"
        );
    }
    {
        let mut fixture = first.lock().unwrap();
        fixture.remote.home = None;
        for id in 1..=102 {
            fixture.add(
                &format!("{id}.ics"),
                if id == 101 { "W/\"weak\"" } else { TAG },
            );
        }
    }
    second
        .lock()
        .unwrap()
        .add("91.ics", "\"other-tenant-link\"");
    let before = first.lock().unwrap().remote.calls.len();
    let result = data(&app, &reader, LIST, json!({"accountId":account})).await;
    assert_eq!(result["state"], "available");
    assert_eq!(result["accountId"], account);
    assert_eq!(result["nextOffset"], 100);
    assert_eq!(elements(&result["items"]).len(), 100);
    assert_eq!(
        first.lock().unwrap().remote.calls[before..]
            .iter()
            .map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_deref()))
            .collect::<Vec<_>>(),
        [
            ("PROPFIND", ROOT, None),
            ("PROPFIND", PRINCIPAL, None),
            ("REPORT", OBJECTS, None)
        ]
    );
    assert_eq!(
        result["items"][0],
        json!({"item":"102.ics","etag":TAG,"deletedAt":"2026-12-08T09:00:00Z",
        "untrustedMetadata":{"displayName":"Fixture & deleted","calendarUri":"personal"}})
    );
    assert_eq!(result["items"][1]["item"], "101.ics");
    assert!(result["items"][1]["etag"].is_null());
    let page = data(
        &app,
        &reader,
        LIST,
        json!({"accountId":account,"limit":2,"offset":100}),
    )
    .await;
    assert_eq!(
        elements(&page["items"])
            .iter()
            .map(|row| string(&row["item"]))
            .collect::<Vec<_>>(),
        ["2.ics", "1.ics"]
    );
    assert!(page["nextOffset"].is_null());
    assert_eq!(
        data(&app, &reader, LIST, json!({"accountId":second_account})).await["items"][0]["etag"],
        "\"other-tenant-link\""
    );
    first.lock().unwrap().name = "x".repeat(300);
    assert_eq!(string(&data(&app,&reader,LIST,json!({"accountId":account,"limit":1})).await["items"][0]["untrustedMetadata"]["displayName"]).len(),256);
    first.lock().unwrap().report_mode = "large";
    invalid(&app, &reader, LIST, json!({"accountId":account})).await;
    first.lock().unwrap().report_mode = "unsupported";
    assert_eq!(
        data(&app, &reader, LIST, json!({"accountId":account})).await,
        json!({"state":"unavailable","reason":"provider-unsupported","accountId":account,"providerStatus":405})
    );
    first.lock().unwrap().report_mode = "";
    for href in [
        format!("{b_url}{OBJECTS}/1.ics"),
        format!("{HOME}other/1.ics"),
        format!("{OBJECTS}/%31.ics"),
    ] {
        first.lock().unwrap().href = Some(href);
        invalid(&app, &reader, LIST, json!({"accountId":account})).await;
    }
    first.lock().unwrap().href = None;
    let capability = data(
        &app,
        &reader,
        "calendar_capabilities",
        json!({"serviceId":generic}),
    )
    .await;
    assert!(strings(&capability["detected"]["extensions"]).contains("nc-calendar-trashbin"));
    assert!(!strings(&capability["postroomOperations"]).contains("list-calendar-trash"));
    first.lock().unwrap().advertise = false;
    let linked = data(
        &app,
        &reader,
        "calendar_capabilities",
        json!({"serviceId":svc}),
    )
    .await;
    assert!(!strings(&linked["detected"]["extensions"]).contains("nc-calendar-trashbin"));
    assert!(
        strings(&linked["postroomOperations"])
            .is_superset(&["list-calendar-trash", "restore-reviewed-calendar-trash"].into())
    );
    first.lock().unwrap().advertise = true;
    let before = first.lock().unwrap().remote.calls.len();
    for (item, tag, expected) in [
        ("11.ics", "\"stale\"", "stale"),
        ("101.ics", TAG, "unverified-version"),
        ("9999.ics", TAG, "stale"),
    ] {
        assert_eq!(
            data(&app, &writer, RESTORE_TOOL, restore(account, item, tag)).await["state"],
            expected
        );
    }
    assert!(
        first.lock().unwrap().remote.calls[before..]
            .iter()
            .all(|(m, _, _)| m != "MOVE")
    );
    let collision = format!("{CALENDAR}12.ics");
    first.lock().unwrap().remote.objects.insert(
        collision.clone(),
        ("\"untouched\"".into(), "Synthetic collision".into()),
    );
    let collision_result = data(&app, &writer, RESTORE_TOOL, restore(account, "12.ics", TAG)).await;
    assert_eq!(collision_result["state"], "rejected");
    assert_eq!(collision_result["providerStatus"], 403);
    {
        let mut fixture = first.lock().unwrap();
        assert!(fixture.deleted.contains_key("12.ics"));
        assert_eq!(
            fixture.remote.objects.remove(&collision).unwrap(),
            ("\"untouched\"".into(), "Synthetic collision".into())
        );
    }
    for (mode, item, expected, status, refresh) in [
        (
            "precondition",
            "13.ics",
            "precondition-failed",
            json!(412),
            "not-requested",
        ),
        (
            "concurrent-change",
            "14.ics",
            "precondition-failed",
            json!(412),
            "not-requested",
        ),
        (
            "unimplemented",
            "15.ics",
            "unavailable",
            json!(501),
            "not-requested",
        ),
        ("multi-status", "16.ics", "uncertain", json!(207), "queued"),
        ("still-deleted", "17.ics", "uncertain", json!(201), "queued"),
        ("lost", "18.ics", "uncertain", Value::Null, "queued"),
    ] {
        first.lock().unwrap().restore_mode = mode;
        let before = first.lock().unwrap().remote.calls.len();
        let result = data(&app, &writer, RESTORE_TOOL, restore(account, item, TAG)).await;
        assert_eq!(
            (
                &result["state"],
                &result["providerStatus"],
                &result["refresh"]
            ),
            (&json!(expected), &status, &json!(refresh))
        );
        let fixture = first.lock().unwrap();
        assert_eq!(
            fixture.remote.calls[before..]
                .iter()
                .filter(|(m, _, _)| m == "MOVE")
                .count(),
            1
        );
        assert_eq!(fixture.deleted.contains_key(item), mode != "lost");
    }
    first.lock().unwrap().restore_mode = "";
    let before = first.lock().unwrap().remote.calls.len();
    let no_calls = second.lock().unwrap().remote.calls.len();
    assert_eq!(
        data(&app, &writer, RESTORE_TOOL, restore(account, "91.ics", TAG)).await,
        json!({"state":"restored","providerStatus":201,"refresh":"queued","accountId":account,"item":"91.ics","unavailableReason":null})
    );
    assert_eq!(
        first.lock().unwrap().remote.calls[before..]
            .iter()
            .map(|(m, _, _)| m.as_str())
            .collect::<Vec<_>>(),
        ["PROPFIND", "PROPFIND", "HEAD", "MOVE", "HEAD"]
    );
    assert!(!first.lock().unwrap().deleted.contains_key("91.ics"));
    assert!(second.lock().unwrap().deleted.contains_key("91.ics"));
    assert_eq!(second.lock().unwrap().remote.calls.len(), no_calls);
    let queue = app.db(None).await;
    assert!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM river_job WHERE kind='sync_dav' AND json_extract(args,'$.service_id')=?").bind(svc).fetch_one(&queue).await.unwrap()>=1);
    let wait_item = |item: &'static str| {
        let db = db.clone();
        let first = first.clone();
        let url = format!("{a_url}{CALENDAR}{item}");
        async move {
            let expected = first.lock().unwrap().remote.objects[&format!("{CALENDAR}{item}")]
                .1
                .clone();
            let raw=eventually("restored calendar item in cache",Duration::from_secs(30),||async{
                sqlx::query_scalar::<_,String>("SELECT o.raw FROM items o JOIN collections c ON c.id=o.collection_id WHERE o.url=? AND c.account_id=?")
                    .bind(&url).bind(svc).fetch_optional(&db).await.unwrap()
            }).await;
            assert_eq!(raw, expected);
        }
    };
    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("trash-worker.log"),
    );
    wait_item("91.ics").await;
    worker.terminate().await;
    sqlx::query("CREATE TRIGGER reject_trash_refresh BEFORE INSERT ON river_job WHEN NEW.kind='sync_dav' BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END").execute(&queue).await.unwrap();
    let refreshed = data(&app, &writer, RESTORE_TOOL, restore(account, "92.ics", TAG)).await;
    assert_eq!(refreshed["state"], "restored");
    assert_eq!(refreshed["refresh"], "scheduled");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT next_sync_at FROM accounts WHERE id=?")
            .bind(svc)
            .fetch_one(&db)
            .await
            .unwrap(),
        -1
    );
    sqlx::query("DROP TRIGGER reject_trash_refresh")
        .execute(&queue)
        .await
        .unwrap();
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("trash-recovery-worker.log"),
    );
    wait_item("92.ics").await;
}
