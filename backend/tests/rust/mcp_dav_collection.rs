use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    dav::{collection, report, row},
    dav_remote::{
        CAL, CARD, authorized, changed, escape, parse_xml, register, seed_collection, tls_http,
        tls_origin, xml_with_ns,
    },
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    openapi::{elements, strings},
    provider::HttpRequest,
    support::{App, Process, eventually},
};

const CAL_WRITE: &str = "calendar_dav_write";
const CARD_WRITE: &str = "contacts_dav_write";
const DAV: &str = "DAV:";
const APPLE: &str = "http://apple.com/ns/ical/";
const CAL_ROOT: &str = "/dav/cal/";
const CARD_ROOT: &str = "/dav/card/";
const CAL_HOME: &str = "/calendars/fixture/";
const CARD_HOME: &str = "/addressbooks/fixture/";
const CAL_EXISTING: &str = "/calendars/fixture/existing/";
const CARD_EXISTING: &str = "/addressbooks/fixture/existing/";
const DISPLAY: &str = "Synthetic <phase> & \"plans\"";
const DESCRIPTION: &str = "One line\n<d:owner>not a property</d:owner> & details";
const COLOR: &str = "#2366AB";
const PRIVATE: &str = "private synthetic provider payload";
const I_NS: &str = r#"xmlns:i="http://apple.com/ns/ical/""#;

#[derive(Clone, Debug)]
struct Collection {
    kind: &'static str,
    props: BTreeMap<&'static str, String>,
}

impl Collection {
    fn xml(&self, path: &str) -> String {
        let marker = match self.kind {
            CAL => "<c:calendar/>",
            CARD => "<a:addressbook/>",
            _ => "",
        };
        let name = escape(
            self.props
                .get("d:displayname")
                .map(String::as_str)
                .unwrap_or("Synthetic"),
        );
        let xml = collection(path, marker, &name, true);
        if let Some(color) = self.props.get("i:calendar-color") {
            xml.replace(
                "</d:prop>",
                &format!(
                    "<i:calendar-color>{}</i:calendar-color></d:prop>",
                    escape(color)
                ),
            )
        } else {
            xml
        }
    }
}

#[derive(Default)]
struct Fixture {
    collections: BTreeMap<String, Collection>,
    homes: Option<Vec<String>>,
    mode: &'static str,
    redirect_href: Option<String>,
    calls: Vec<(String, String, Option<String>)>,
}

fn propstat(property: &str, status: i32) -> String {
    format!(
        "<d:propstat><d:prop><{property}/></d:prop><d:status>HTTP/1.1 {status} Fixture</d:status></d:propstat>"
    )
}

fn serve(request: HttpRequest, state: &Mutex<Fixture>) -> Option<Response> {
    if !authorized(&request) {
        return Some(StatusCode::UNAUTHORIZED.into_response());
    }
    let path = request.uri.path();
    let method = request.method.as_str();
    let mut state = state.lock().unwrap();
    let if_none = request
        .headers
        .get(header::IF_NONE_MATCH)
        .map(|v| v.to_str().unwrap().to_owned());
    assert!(!request.headers.contains_key(header::IF_MATCH));
    state
        .calls
        .push((method.into(), path.into(), if_none.clone()));
    let root = parse_xml(&request.body);
    let response = match method {
        "PROPFIND" => {
            assert!(root.is(DAV, "propfind"));
            match path {
                CAL_ROOT | CARD_ROOT => {
                    let (key, home) = if path == CAL_ROOT {
                        ("c:calendar-home-set", CAL_HOME)
                    } else {
                        ("a:addressbook-home-set", CARD_HOME)
                    };
                    let defaults = [home.to_owned()];
                    let hrefs = state
                        .homes
                        .as_deref()
                        .unwrap_or(&defaults)
                        .iter()
                        .map(|value| format!("<d:href>{}</d:href>", escape(value)))
                        .collect::<String>();
                    report([row(path, &format!("<{key}>{hrefs}</{key}>"))])
                }
                CAL_HOME | CARD_HOME => {
                    assert_eq!(request.headers["depth"], "1");
                    xml_with_ns(
                        I_NS,
                        std::iter::once(collection(path, "", "", false)).chain(
                            state
                                .collections
                                .iter()
                                .filter(|(href, _)| href.starts_with(path))
                                .map(|(href, item)| item.xml(href)),
                        ),
                    )
                }
                _ => state.collections.get(path).map_or_else(
                    || (StatusCode::NOT_FOUND, PRIVATE).into_response(),
                    |item| xml_with_ns(I_NS, [item.xml(path)]),
                ),
            }
        }
        "REPORT" => {
            assert!(root.is(CAL, "calendar-query") || root.is(CARD, "addressbook-query"));
            report([])
        }
        "MKCALENDAR" | "MKCOL" | "PROPPATCH" => {
            assert_eq!(
                request.headers[header::CONTENT_TYPE],
                "application/xml; charset=utf-8"
            );
            let create = method != "PROPPATCH";
            let calendar = match method {
                "MKCALENDAR" => true,
                "MKCOL" => false,
                _ => state.collections[path].kind == CAL,
            };
            let kind = if calendar { CAL } else { CARD };
            let expected = match method {
                "MKCALENDAR" => (CAL, "mkcalendar"),
                "MKCOL" => (DAV, "mkcol"),
                _ => (DAV, "propertyupdate"),
            };
            assert!(root.is(expected.0, expected.1));
            assert_eq!(root.children.len(), 1);
            let properties = &root.child(DAV, "set").child(DAV, "prop").children;
            let fields = properties
                .iter()
                .map(|node| {
                    let name = match (node.ns.as_str(), node.name.as_str()) {
                        (DAV, "displayname") => "d:displayname",
                        (CAL, "calendar-description") if calendar => "c:calendar-description",
                        (CARD, "addressbook-description") if !calendar => {
                            "a:addressbook-description"
                        }
                        (APPLE, "calendar-color") if calendar => "i:calendar-color",
                        (DAV, "resourcetype") if create && !calendar => {
                            assert_eq!(node.children.len(), 2);
                            assert!(
                                node.children[0].is(DAV, "collection")
                                    && node.children[1].is(CARD, "addressbook")
                            );
                            "d:resourcetype"
                        }
                        _ => panic!("unexpected property {node:?}"),
                    };
                    (name, node.text.clone())
                })
                .collect::<BTreeMap<_, _>>();
            assert_eq!(fields.len(), properties.len());
            let mode = state.mode;
            if create {
                assert_eq!(if_none.as_deref(), Some("*"));
                let home = if calendar { CAL_HOME } else { CARD_HOME };
                assert_eq!(path.strip_prefix(home).unwrap().matches('/').count(), 1);
                if state.collections.contains_key(path) {
                    return Some((StatusCode::PRECONDITION_FAILED, PRIVATE).into_response());
                }
                let name = if calendar {
                    "c:mkcalendar-response"
                } else {
                    "d:mkcol-response"
                };
                let xml = |reject: bool| {
                    let props = fields
                        .keys()
                        .map(|field| {
                            propstat(
                                field,
                                if !reject {
                                    200
                                } else if *field == "d:displayname" {
                                    403
                                } else {
                                    424
                                },
                            )
                        })
                        .collect::<String>();
                    format!(
                        r#"<{name} xmlns:d="DAV:" xmlns:c="{CAL}" xmlns:a="{CARD}">{props}</{name}>"#
                    )
                };
                if mode == "creation-rejected" {
                    return Some((StatusCode::FORBIDDEN, xml(true)).into_response());
                }
                let body = if calendar { String::new() } else { xml(false) };
                if mode != "missing-collection" {
                    state.collections.insert(
                        path.into(),
                        Collection {
                            kind: if mode == "wrong-kind" { DAV } else { kind },
                            props: fields,
                        },
                    );
                }
                (StatusCode::CREATED, body).into_response()
            } else {
                assert!(if_none.is_none());
                let item = state.collections.get_mut(path).unwrap();
                let props = fields
                    .into_iter()
                    .filter_map(|(name, value)| {
                        let code = match mode {
                            "mixed" if name != "d:displayname" => {
                                if name.ends_with("description") {
                                    403
                                } else {
                                    424
                                }
                            }
                            "reject-update" => {
                                if name == "d:displayname" {
                                    403
                                } else {
                                    424
                                }
                            }
                            "missing-property" if name == "d:displayname" => return None,
                            _ => {
                                item.props.insert(name, value);
                                200
                            }
                        };
                        Some(propstat(name, code))
                    })
                    .collect::<String>();
                match mode {
                    "lost" => return None,
                    "standard-missing-body" => StatusCode::NO_CONTENT.into_response(),
                    _ => {
                        let href = escape(state.redirect_href.as_deref().unwrap_or(path));
                        xml_with_ns(
                            I_NS,
                            [format!(
                                "<d:response><d:href>{href}</d:href>{props}</d:response>"
                            )],
                        )
                    }
                }
            }
        }
        _ => panic!("unexpected {method} {path}"),
    };
    Some(response)
}

fn create(svc: i64) -> Value {
    json!({"operation":"create","serviceId":svc,"slug":"fixture-item","displayName":DISPLAY})
}
fn update(cid: i64) -> Value {
    json!({"operation":"update","collectionId":cid,"displayName":DISPLAY})
}

async fn data(app: &App, token: &str, name: &str, args: Value) -> Value {
    let reply = tool(app, token, name, args).await;
    assert!(!reply.to_string().contains(PRIVATE));
    assert!(!reply.to_string().contains(crate::dav::PASSWORD));
    reply
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{reply}"))
        .clone()
}

async fn set_due(db: &SqlitePool, svc: i64) {
    sqlx::query("UPDATE accounts SET next_sync_at=5000000000 WHERE id=?")
        .bind(svc)
        .execute(db)
        .await
        .unwrap();
}
async fn due(db: &SqlitePool, svc: i64) -> i64 {
    sqlx::query_scalar("SELECT next_sync_at FROM accounts WHERE id=?")
        .bind(svc)
        .fetch_one(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn mcp_dav_collection_writes_validate_xml_targets_and_recover_refreshes() {
    let first = Arc::new(Mutex::new(Fixture::default()));
    for (path, kind, name) in [
        (CAL_EXISTING, CAL, "Before calendar"),
        (CARD_EXISTING, CARD, "Before address book"),
    ] {
        first.lock().unwrap().collections.insert(
            path.into(),
            Collection {
                kind,
                props: [("d:displayname", name.into())].into(),
            },
        );
    }
    let peer = tls_http({
        let first = first.clone();
        move |request| {
            let first = first.clone();
            async move { serve(request, &first) }
        }
    })
    .await;
    let second = Arc::new(Mutex::new(Fixture::default()));
    let trap = tls_http({
        let second = second.clone();
        move |request| {
            let second = second.clone();
            async move { serve(request, &second) }
        }
    })
    .await;
    let base = tls_origin(&peer);
    let foreign = tls_origin(&trap);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let cal = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let card = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read", "contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.write", "contacts.write"]).await;
    let cal_svc = register(&app, &owner, "caldav", &format!("{base}{CAL_ROOT}")).await;
    let card_svc = register(&app, &owner, "carddav", &format!("{base}{CARD_ROOT}")).await;
    let direct = register(&app, &owner, "caldav", &format!("{base}{CAL_EXISTING}")).await;
    let db = app.db(Some(&owner)).await;
    let foreign_cid =
        seed_collection(&db, cal_svc, &format!("{foreign}{CAL_EXISTING}"), true).await;
    let cal_id = seed_collection(&db, cal_svc, &format!("{base}{CAL_EXISTING}"), true).await;
    let card_id = seed_collection(&db, card_svc, &format!("{base}{CARD_EXISTING}"), true).await;
    let spec = app.get("/openapi.json", None, 200).await;
    let contract = &spec["components"]["schemas"]["ToolCallParams"]["oneOf"];
    for (token, name, opposite, scope, model) in [
        (
            &cal,
            CAL_WRITE,
            CARD_WRITE,
            "calendar.write",
            "CalendarCollectionWrite",
        ),
        (
            &card,
            CARD_WRITE,
            CAL_WRITE,
            "contacts.write",
            "ContactsCollectionWrite",
        ),
    ] {
        let tools = listing(&app, token).await;
        assert!(!tools.contains_key(opposite));
        assert!(!listing(&app, &reader).await.contains_key(name));
        for (actor, tool_name) in [(&reader, name), (token, opposite)] {
            let reply = tool(&app, actor, tool_name, create(1)).await;
            assert_eq!(reply["isError"], true);
            assert!(reply.to_string().contains("Reauthorize"));
        }
        let definition = &tools[name];
        assert_eq!(definition["_meta"]["postroom/scope"], scope);
        assert_eq!(
            definition["annotations"],
            json!({"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":true})
        );
        let variants = elements(&definition["inputSchema"]["oneOf"]);
        let find = |op| {
            variants
                .iter()
                .find(|item| item["properties"]["operation"]["const"] == op)
                .unwrap()
        };
        assert_eq!(
            strings(&find("create")["required"]),
            ["operation", "serviceId", "slug", "displayName"].into()
        );
        assert_eq!(
            strings(&find("update")["required"]),
            ["operation", "collectionId"].into()
        );
        assert_eq!(find("create")["properties"]["slug"]["maxLength"], 63);
        assert_eq!(
            find("update")["properties"].get("color").is_some(),
            name == CAL_WRITE
        );
        assert!(strings(&definition["outputSchema"]["required"]).contains("refresh"));
        let variant = elements(contract)
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            variant["properties"]["arguments"]["$ref"],
            format!("#/components/schemas/{model}")
        );
    }
    let before = first.lock().unwrap().calls.len();
    for (token, name, args) in [
        (&cal, CAL_WRITE, create(0)),
        (&card, CARD_WRITE, update(0)),
        (&cal, CAL_WRITE, create(99999)),
        (&cal, CAL_WRITE, update(99999)),
        (&cal, CAL_WRITE, create(card_svc)),
        (&card, CARD_WRITE, create(cal_svc)),
        (&cal, CAL_WRITE, update(card_id)),
        (&card, CARD_WRITE, update(cal_id)),
        (&outsider, CAL_WRITE, create(cal_svc)),
        (&outsider, CARD_WRITE, create(card_svc)),
        (&outsider, CAL_WRITE, update(cal_id)),
        (&outsider, CARD_WRITE, update(card_id)),
        (
            &cal,
            CAL_WRITE,
            changed(&create(cal_svc), json!({"displayName":" "})),
        ),
        (
            &cal,
            CAL_WRITE,
            changed(&create(cal_svc), json!({"displayName":"å".repeat(129)})),
        ),
        (
            &card,
            CARD_WRITE,
            changed(&create(card_svc), json!({"description":" ".repeat(2049)})),
        ),
        (
            &card,
            CARD_WRITE,
            changed(&update(card_id), json!({"displayName":"bad\0name"})),
        ),
        (
            &card,
            CARD_WRITE,
            changed(&update(card_id), json!({"color":COLOR})),
        ),
        (
            &cal,
            CAL_WRITE,
            changed(&update(cal_id), json!({"color":"not-color"})),
        ),
        (
            &cal,
            CAL_WRITE,
            changed(&update(cal_id), json!({"description":"\u{fffe}"})),
        ),
        (
            &cal,
            CAL_WRITE,
            changed(&update(cal_id), json!({"body":"<d:owner/>"})),
        ),
        (
            &cal,
            CAL_WRITE,
            changed(&update(cal_id), json!({"headers":{}})),
        ),
        (
            &card,
            CARD_WRITE,
            json!({"operation":"update","collectionId":card_id}),
        ),
        (
            &card,
            CARD_WRITE,
            json!({"operation":"delete","collectionId":card_id}),
        ),
        (&cal, CAL_WRITE, update(foreign_cid)),
    ] {
        invalid(&app, token, name, args).await;
    }
    for slug in [
        "".into(),
        "a".repeat(64),
        "../new".into(),
        "one/two".into(),
        "%2e".into(),
        "https://example.test".into(),
        "some?child".into(),
        "_leading".into(),
    ] {
        invalid(
            &app,
            &cal,
            CAL_WRITE,
            changed(&create(cal_svc), json!({"slug":slug})),
        )
        .await;
    }
    assert_eq!(first.lock().unwrap().calls.len(), before);
    invalid(&app, &cal, CAL_WRITE, create(direct)).await;
    for homes in [
        vec![format!("{foreign}{CAL_HOME}")],
        vec![CAL_HOME.into(), "/alternate/".into()],
    ] {
        first.lock().unwrap().homes = Some(homes);
        invalid(&app, &cal, CAL_WRITE, create(cal_svc)).await;
    }
    first.lock().unwrap().homes = None;
    assert!(second.lock().unwrap().calls.is_empty());
    assert!(
        first.lock().unwrap().calls[before..]
            .iter()
            .all(|(m, _, _)| m == "PROPFIND")
    );
    for (token, name, svc, cid, home, existing, description) in [
        (
            &cal,
            CAL_WRITE,
            cal_svc,
            cal_id,
            CAL_HOME,
            CAL_EXISTING,
            "c:calendar-description",
        ),
        (
            &card,
            CARD_WRITE,
            card_svc,
            card_id,
            CARD_HOME,
            CARD_EXISTING,
            "a:addressbook-description",
        ),
    ] {
        let extras = if name == CAL_WRITE {
            json!({"description":DESCRIPTION,"color":COLOR})
        } else {
            json!({"description":DESCRIPTION})
        };
        let path = format!("{home}fixture-item/");
        let start = first.lock().unwrap().calls.len();
        let reply = data(&app, token, name, changed(&create(svc), extras.clone())).await;
        assert_eq!(reply["state"], "confirmed");
        assert_eq!(reply["providerStatus"], 201);
        assert_eq!(reply["serviceId"], svc);
        assert!(reply["collectionId"].is_null());
        assert_eq!(reply["slug"], "fixture-item");
        assert_eq!(reply["refresh"], "queued");
        assert!(
            elements(&reply["properties"])
                .iter()
                .all(|p| p["state"] == "reported-success")
        );
        let saved = {
            let fixture = first.lock().unwrap();
            let log = &fixture.calls[start..];
            assert_eq!(
                log.iter()
                    .map(|(method, _, _)| method.as_str())
                    .collect::<Vec<_>>(),
                [
                    "PROPFIND",
                    if name == CAL_WRITE {
                        "MKCALENDAR"
                    } else {
                        "MKCOL"
                    },
                    "PROPFIND"
                ]
            );
            assert_eq!(log[1].1, path);
            assert_eq!(log[1].2.as_deref(), Some("*"));
            let saved = fixture.collections[&path].props.clone();
            assert_eq!(saved["d:displayname"], DISPLAY);
            assert_eq!(saved[description], DESCRIPTION);
            if name == CAL_WRITE {
                assert_eq!(saved["i:calendar-color"], COLOR);
            }
            saved
        };
        let collision = data(
            &app,
            token,
            name,
            changed(&create(svc), json!({"displayName":"Do not overwrite"})),
        )
        .await;
        assert_eq!(collision["state"], "collision");
        assert_eq!(collision["providerStatus"], 412);
        assert_eq!(collision["refresh"], "not-requested");
        assert_eq!(first.lock().unwrap().collections[&path].props, saved);
        let reply = data(&app, token, name, changed(&update(cid), extras.clone())).await;
        assert_eq!(reply["state"], "confirmed");
        assert_eq!(reply["collectionId"], cid);
        assert!(
            elements(&reply["properties"])
                .iter()
                .all(|p| p["providerStatus"] == 200)
        );
        {
            let mut fixture = first.lock().unwrap();
            assert_eq!(
                fixture.collections[existing].props[description],
                DESCRIPTION
            );
            assert_eq!(
                fixture.collections[existing].props["d:displayname"],
                DISPLAY
            );
            fixture.mode = "creation-rejected";
        }
        let failed = data(
            &app,
            token,
            name,
            changed(
                &create(svc),
                json!({"slug":"failed-create","description":DESCRIPTION}),
            ),
        )
        .await;
        assert_eq!(failed["state"], "rejected");
        assert_eq!(failed["refresh"], "not-requested");
        assert_eq!(
            elements(&failed["properties"])
                .iter()
                .map(|p| p["providerStatus"].as_i64().unwrap())
                .collect::<std::collections::BTreeSet<_>>(),
            [403, 424].into()
        );
        assert!(
            !first
                .lock()
                .unwrap()
                .collections
                .contains_key(&format!("{home}failed-create/"))
        );
        for (mode, expected, refresh) in [
            ("mixed", "uncertain", "queued"),
            ("reject-update", "rejected", "not-requested"),
            ("missing-property", "uncertain", "queued"),
            ("standard-missing-body", "uncertain", "queued"),
            ("lost", "uncertain", "queued"),
        ] {
            first.lock().unwrap().mode = mode;
            set_due(&db, svc).await;
            let reply = data(&app, token, name, changed(&update(cid), extras.clone())).await;
            assert_eq!(reply["state"], expected, "{mode}: {reply}");
            assert_eq!(reply["refresh"], refresh);
            assert_eq!(
                due(&db, svc).await,
                if refresh == "queued" {
                    -1
                } else {
                    5_000_000_000
                }
            );
            if mode == "mixed" {
                let properties = elements(&reply["properties"]);
                let get = |name| properties.iter().find(|p| p["property"] == name).unwrap();
                assert_eq!(get("displayName")["state"], "reported-success");
                assert_eq!(get("description")["state"], "failed");
                assert_eq!(get("description")["providerStatus"], 403);
                if name == CAL_WRITE {
                    assert_eq!(get("color")["providerStatus"], 424);
                }
            }
        }
        first.lock().unwrap().mode = "";
    }
    first.lock().unwrap().mode = "wrong-kind";
    let reply = data(
        &app,
        &card,
        CARD_WRITE,
        changed(&create(card_svc), json!({"slug":"plain-collection"})),
    )
    .await;
    assert_eq!(reply["state"], "uncertain");
    assert_eq!(reply["refresh"], "queued");
    {
        let mut fixture = first.lock().unwrap();
        fixture.mode = "";
        fixture.redirect_href = Some(format!("{foreign}{CAL_EXISTING}"));
    }
    let reply = data(&app, &cal, CAL_WRITE, update(cal_id)).await;
    assert_eq!(reply["state"], "uncertain");
    assert_eq!(reply["properties"][0]["state"], "unconfirmed");
    assert!(second.lock().unwrap().calls.is_empty());
    first.lock().unwrap().redirect_href = None;
    let cache = |name: String| {
        let db = db.clone();
        async move {
            sqlx::query_as::<_, (i64, String, Option<String>)>(
                "SELECT id,name,color FROM collections WHERE account_id=? AND name=?",
            )
            .bind(cal_svc)
            .bind(name)
            .fetch_all(&db)
            .await
            .unwrap()
        }
    };
    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("collection-write-worker.log"),
    );
    eventually(
        "collection cache refresh",
        Duration::from_secs(30),
        || async {
            let rows = cache(DISPLAY.into()).await;
            rows.iter()
                .any(|row| row.2.as_deref() == Some(COLOR))
                .then_some(())
        },
    )
    .await;
    worker.terminate().await;
    let queue = app.db(None).await;
    sqlx::query("CREATE TRIGGER reject_collection_refresh BEFORE INSERT ON river_job WHEN NEW.kind='sync_dav' BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END")
        .execute(&queue).await.unwrap();
    let display = "Durable refresh after the queue recovers";
    let reply = data(
        &app,
        &cal,
        CAL_WRITE,
        changed(&update(cal_id), json!({"displayName":display})),
    )
    .await;
    assert_eq!(reply["state"], "confirmed");
    assert_eq!(reply["refresh"], "scheduled");
    assert_eq!(due(&db, cal_svc).await, -1);
    assert!(cache(display.into()).await.is_empty());
    sqlx::query("DROP TRIGGER reject_collection_refresh")
        .execute(&queue)
        .await
        .unwrap();
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("collection-recovery-worker.log"),
    );
    eventually(
        "recovered collection refresh",
        Duration::from_secs(30),
        || async {
            let rows = cache(display.into()).await;
            (!rows.is_empty()).then_some(rows)
        },
    )
    .await
    .into_iter()
    .for_each(|(id, name, color)| {
        assert_eq!(
            (id, name, color),
            (cal_id, display.into(), Some(COLOR.into()))
        );
    });
}
