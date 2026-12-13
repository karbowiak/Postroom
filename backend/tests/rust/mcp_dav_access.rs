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
use sqlx::SqlitePool;

use crate::{
    dav::{PASSWORD, report, row},
    dav_remote::{
        CS, escape, parse_xml, register, seed_collection, tls_http, tls_origin, xml_with_ns,
    },
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    nextcloud_peer::{
        BOOK, CALENDAR, DAV, DETAIL, Nextcloud, PRINCIPAL, ROOT, link, linked, origin,
    },
    openapi::{elements, strings},
    provider::{HttpRequest, Peer},
    support::{App, Process, eventually, string},
};

const CAL_READ: &str = "calendar_collection_access";
const CARD_READ: &str = "contacts_collection_access";
const CAL_WRITE: &str = "calendar_collection_access_update";
const CARD_WRITE: &str = "contacts_collection_access_update";
const OC: &str = "http://owncloud.org/ns";
const PUBLIC: &str = "/cloud/remote.php/dav/public-calendars/synthetic-token";

struct Access {
    remote: Nextcloud,
    owner: Option<String>,
    published: Option<String>,
    mode: &'static str,
    manage: bool,
    ignore_shares: bool,
    tag: Option<String>,
    shares: BTreeMap<&'static str, BTreeMap<String, &'static str>>,
}

impl Default for Access {
    fn default() -> Self {
        Self {
            remote: Nextcloud::default(),
            owner: None,
            published: None,
            mode: "",
            manage: true,
            ignore_shares: false,
            tag: Some("\"initial-version\"".into()),
            shares: [(CALENDAR, BTreeMap::new()), (BOOK, BTreeMap::new())].into(),
        }
    }
}

fn access_xml(response: String) -> Response {
    xml_with_ns(&format!(r#"xmlns:o="{OC}" xmlns:s="{CS}""#), [response])
}

impl Access {
    fn properties(&self, request: &HttpRequest) -> Response {
        let path = request.uri.path();
        assert_eq!(request.headers["depth"], "0");
        let body = parse_xml(&request.body);
        let props = body
            .child(DAV, "prop")
            .children
            .iter()
            .map(|node| (node.ns.as_str(), node.name.as_str()))
            .collect::<BTreeSet<_>>();
        let principals = format!("{ROOT}principals/");
        if let Some(principal) = path.strip_prefix(&principals) {
            assert_eq!(props, [(DAV, "resourcetype")].into());
            if matches!(
                principal,
                "users/test-reader/" | "groups/test-team/" | "users/test-race/"
            ) {
                return report([row(path, "<d:resourcetype><d:principal/></d:resourcetype>")]);
            }
            return (StatusCode::NOT_FOUND, DETAIL).into_response();
        }
        assert!(
            props.is_superset(
                &[
                    (DAV, "owner"),
                    (DAV, "current-user-principal"),
                    (OC, "invite"),
                    (CS, "publish-url")
                ]
                .into()
            )
        );
        let kind = if path == CALENDAR {
            "<c:calendar/>"
        } else {
            "<a:addressbook/>"
        };
        let owner = escape(self.owner.as_deref().unwrap_or(PRINCIPAL));
        let manage = if self.manage {
            "<d:privilege><d:write-acl/></d:privilege>"
        } else {
            ""
        };
        let mut acl=format!("<d:resourcetype><d:collection/>{kind}</d:resourcetype><d:owner><d:href>{owner}</d:href></d:owner>
            <d:current-user-principal><d:href>{PRINCIPAL}</d:href></d:current-user-principal>
            <d:current-user-privilege-set><d:privilege><d:read/></d:privilege>{manage}</d:current-user-privilege-set>");
        if let Some(tag) = &self.tag {
            acl.push_str(&format!("<d:getetag>{}</d:getetag>", escape(tag)));
        }
        let mut missing = String::new();
        if self.ignore_shares {
            missing.push_str("<o:invite/>");
        } else {
            acl.push_str("<o:invite>");
            for (href, role) in &self.shares[path] {
                acl.push_str(&format!(
                    "<o:user><d:href>{}</d:href><o:access><o:{role}/></o:access></o:user>",
                    escape(href)
                ));
            }
            acl.push_str("</o:invite>");
        }
        if path == CALENDAR {
            acl.push_str("<s:allowed-sharing-modes><s:can-be-shared/><s:can-be-published/></s:allowed-sharing-modes>");
        }
        if let Some(published) = &self.published
            && path == CALENDAR
        {
            acl.push_str(&format!(
                "<s:publish-url><d:href>{}</d:href></s:publish-url>",
                escape(published)
            ));
        } else {
            missing.push_str("<s:publish-url/>");
        }
        let entry = row(path, &acl);
        let entry = if missing.is_empty() {
            entry
        } else {
            entry.replace("</d:response>",&format!("<d:propstat><d:prop>{missing}</d:prop><d:status>HTTP/1.1 404 Missing</d:status></d:propstat></d:response>"))
        };
        access_xml(entry)
    }

    fn reply(&mut self, request: HttpRequest) -> Option<Response> {
        if !self.remote.authorize(&request) {
            return Some(StatusCode::UNAUTHORIZED.into_response());
        }
        let path = request.uri.path();
        let method = request.method.as_str();
        let response = match method {
            "PROPFIND"
                if matches!(path, CALENDAR | BOOK)
                    || path.starts_with(&format!("{ROOT}principals/")) && path != PRINCIPAL =>
            {
                self.properties(&request)
            }
            "GET" => panic!("access workflow must never fetch {path}"),
            "POST" => {
                assert!(matches!(path, CALENDAR | BOOK));
                assert_eq!(
                    request.headers[header::CONTENT_TYPE],
                    "application/xml; charset=utf-8"
                );
                assert!(!request.headers.contains_key(header::IF_NONE_MATCH));
                let root = parse_xml(&request.body);
                if self.mode == "provider-stale" {
                    self.tag = Some("\"changed-on-provider\"".into());
                }
                if request
                    .headers
                    .get(header::IF_MATCH)
                    .map(|v| v.to_str().unwrap())
                    != self.tag.as_deref()
                {
                    return Some((StatusCode::PRECONDITION_FAILED, DETAIL).into_response());
                }
                match self.mode {
                    "rejected" => return Some((StatusCode::FORBIDDEN, DETAIL).into_response()),
                    "incomplete" => return Some(access_xml(row(path, "<o:invite/>"))),
                    "no-effect" => return Some(StatusCode::OK.into_response()),
                    _ => {}
                }
                let status = if root.is(OC, "share") {
                    let [entry] = root.children.as_slice() else {
                        panic!("{root:?}");
                    };
                    let href = entry.child(DAV, "href").text.clone();
                    assert!(
                        href.starts_with("principal:principals/users/")
                            || href.starts_with("principal:principals/groups/")
                    );
                    let shares = self.shares.get_mut(path).unwrap();
                    if entry.is(OC, "remove") {
                        assert_eq!(entry.children.len(), 1);
                        shares.remove(&href).unwrap();
                    } else {
                        assert!(entry.is(OC, "set"));
                        assert!(
                            entry
                                .children
                                .iter()
                                .all(|n| n.is(DAV, "href") || n.is(OC, "read-write"))
                        );
                        shares.insert(
                            href,
                            if entry.children.iter().any(|n| n.is(OC, "read-write")) {
                                "read-write"
                            } else {
                                "read"
                            },
                        );
                    }
                    StatusCode::OK
                } else {
                    assert_eq!(path, CALENDAR);
                    assert!(root.children.is_empty());
                    if root.is(CS, "publish-calendar") {
                        self.published = Some(format!("{}{PUBLIC}", origin(&request)));
                        StatusCode::ACCEPTED
                    } else {
                        assert!(root.is(CS, "unpublish-calendar"));
                        self.published = None;
                        StatusCode::OK
                    }
                };
                if self.mode == "lose-response" {
                    return None;
                }
                status.into_response()
            }
            _ => self.remote.ordinary(&request, "1, calendar-access"),
        };
        Some(response)
    }
}

async fn peer(state: &Arc<Mutex<Access>>) -> Peer {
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

fn change(operation: &str, principal: Option<&Value>, access: Option<&str>) -> Value {
    let mut args = json!({"operation":operation});
    if let Some(principal) = principal {
        args["principal"] = principal.clone();
    }
    if let Some(access) = access {
        args["access"] = json!(access);
    }
    args
}

async fn preview(app: &App, token: &str, name: &str, cid: i64, change: &Value) -> Value {
    let reply = data(
        app,
        token,
        name,
        json!({"collectionId":cid,"change":change}),
    )
    .await;
    assert_eq!(reply["state"], "review-required");
    assert_eq!(reply["refresh"], "not-requested");
    assert_eq!(reply["access"]["collectionId"], cid);
    assert!(reply["review"].is_string());
    reply["review"].clone()
}

async fn apply(
    app: &App,
    token: &str,
    name: &str,
    cid: i64,
    change: &Value,
    review: &Value,
) -> Value {
    data(
        app,
        token,
        name,
        json!({"collectionId":cid,"change":change,"review":review}),
    )
    .await
}

fn calls(a: &Arc<Mutex<Access>>, b: &Arc<Mutex<Access>>, method: &str) -> usize {
    [a, b]
        .iter()
        .map(|state| {
            state
                .lock()
                .unwrap()
                .remote
                .calls
                .iter()
                .filter(|(m, _, _)| m == method)
                .count()
        })
        .sum()
}

async fn generation(db: &SqlitePool, svc: i64) -> (i64, i64) {
    sqlx::query_as("SELECT generation,next_sync_at FROM accounts WHERE id=?")
        .bind(svc)
        .fetch_one(db)
        .await
        .unwrap()
}

async fn wait_refresh(app: &App, db: &SqlitePool, svc: i64, after: i64) {
    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("access-refresh-worker.log"),
    );
    eventually("linked calendar access refresh",Duration::from_secs(30),||async{
        sqlx::query_scalar::<_,i64>("SELECT generation FROM accounts WHERE id=? AND generation>? AND next_sync_at>=0 AND last_synced_at IS NOT NULL")
            .bind(svc).bind(after).fetch_optional(db).await.unwrap()
    }).await;
    worker.terminate().await;
}

#[tokio::test]
async fn mcp_dav_collection_access_scopes_reviews_publication_and_refresh_recovery() {
    let first = Arc::new(Mutex::new(Access::default()));
    let second = Arc::new(Mutex::new(Access::default()));
    let a = peer(&first).await;
    let b = peer(&second).await;
    let a_url = tls_origin(&a);
    let b_url = tls_origin(&b);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, outside) = app.users().await;
    let client = oauth_client(&app).await;
    let cal_read = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let cal_write = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let card_read = oauth_access(&app, &owner, &client, &["contacts.read"]).await;
    let card_write = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let outsider = oauth_access(
        &app,
        &outside,
        &client,
        &["calendar.read", "calendar.write"],
    )
    .await;
    let primary = link(&app, &owner, &a_url).await;
    let secondary = link(&app, &owner, &b_url).await;
    let svc = linked(&primary, "caldav");
    let generic_svc = register(&app, &owner, "caldav", &format!("{a_url}{ROOT}")).await;
    let db = app.db(Some(&owner)).await;
    let calendar = seed_collection(&db, svc, &format!("{a_url}{CALENDAR}"), true).await;
    let book = seed_collection(
        &db,
        linked(&primary, "carddav"),
        &format!("{a_url}{BOOK}"),
        true,
    )
    .await;
    let another = seed_collection(
        &db,
        linked(&secondary, "caldav"),
        &format!("{b_url}{CALENDAR}"),
        true,
    )
    .await;
    let foreign = seed_collection(&db, svc, &format!("{b_url}{CALENDAR}"), true).await;
    let arbitrary = seed_collection(&db, svc, &format!("{a_url}{ROOT}other-path/"), true).await;
    let generic = seed_collection(&db, generic_svc, &format!("{a_url}{CALENDAR}"), true).await;
    sqlx::query("INSERT OR REPLACE INTO configuration(key,value) VALUES('calendar.syncIntervalMinutes','0')")
        .execute(&db)
        .await
        .unwrap();
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    for (token, name, opposite, scope) in [
        (&cal_read, CAL_READ, CAL_WRITE, "calendar.read"),
        (&card_read, CARD_READ, CARD_WRITE, "contacts.read"),
        (&cal_write, CAL_WRITE, CAL_READ, "calendar.write"),
        (&card_write, CARD_WRITE, CARD_READ, "contacts.write"),
    ] {
        let list = listing(&app, token).await;
        assert_eq!(
            [CAL_READ, CARD_READ, CAL_WRITE, CARD_WRITE]
                .iter()
                .filter(|item| list.contains_key(**item))
                .copied()
                .collect::<Vec<_>>(),
            [name]
        );
        assert_eq!(list[name]["_meta"]["postroom/scope"], scope);
        assert_eq!(list[name]["inputSchema"]["additionalProperties"], false);
        assert_eq!(
            list[name]["annotations"]["readOnlyHint"],
            scope.ends_with(".read")
        );
        let denied = tool(&app, token, opposite, json!({"collectionId":1})).await;
        assert_eq!(denied["isError"], true);
        assert!(denied.to_string().contains("Reauthorize"));
    }
    let schema = &listing(&app, &card_write).await[CARD_WRITE]["inputSchema"];
    assert_eq!(
        strings(&schema["required"]),
        ["collectionId", "change"].into()
    );
    let operations = elements(&schema["$defs"]["ShareChange"]["oneOf"])
        .iter()
        .map(|v| string(&v["properties"]["operation"]["const"]))
        .collect::<BTreeSet<_>>();
    assert_eq!(operations, ["share", "set-access", "unshare"].into());
    assert!(
        listing(&app, &cal_write).await[CAL_WRITE]["inputSchema"]["$defs"]
            .get("PublicationChange")
            .is_some()
    );
    for (name, model) in [
        (CAL_WRITE, "CalendarAccessUpdate"),
        (CARD_WRITE, "ContactsAccessUpdate"),
    ] {
        let calls = elements(&schemas["ToolCallParams"]["oneOf"]);
        let variant = calls
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            variant["properties"]["arguments"]["$ref"],
            format!("#/components/schemas/{model}")
        );
    }
    assert!(
        elements(&schemas["ToolData"]["anyOf"])
            .contains(&json!({"$ref":"#/components/schemas/CollectionAccessUpdate"}))
    );
    let user = json!({"kind":"user","id":"test-reader"});
    let group = json!({"kind":"group","id":"test-team"});
    let publish = change("publish", None, None);
    let share = change("share", Some(&user), Some("read-only"));
    let read = |cid| json!({"collectionId":cid});
    let write = |cid, change: Value| json!({"collectionId":cid,"change":change});
    let counts = || {
        [
            first.lock().unwrap().remote.calls.len(),
            second.lock().unwrap().remote.calls.len(),
        ]
    };
    let before = counts();
    for (token, name, args) in [
        (&outsider, CAL_READ, read(calendar)),
        (&outsider, CAL_WRITE, write(calendar, publish.clone())),
        (&cal_read, CAL_READ, read(book)),
        (&cal_read, CAL_READ, read(generic)),
        (&cal_read, CAL_READ, read(foreign)),
        (&cal_read, CAL_READ, read(arbitrary)),
        (
            &cal_write,
            CAL_WRITE,
            write(calendar, json!({"operation":"acl","body":"<d:acl/>"})),
        ),
        (
            &cal_write,
            CAL_WRITE,
            write(
                calendar,
                json!({"operation":"publish","url":"https://example.test/"}),
            ),
        ),
        (
            &cal_write,
            CAL_WRITE,
            write(
                calendar,
                change(
                    "share",
                    Some(&json!({"kind":"user","id":"../outside"})),
                    Some("read-only"),
                ),
            ),
        ),
        (&card_write, CARD_WRITE, write(book, publish.clone())),
    ] {
        invalid(&app, token, name, args).await;
    }
    assert_eq!(counts(), before);
    let posted = || calls(&first, &second, "POST");
    let before = posted();
    first.lock().unwrap().owner = Some(format!("{ROOT}principals/users/other/"));
    invalid(
        &app,
        &cal_write,
        CAL_WRITE,
        write(calendar, publish.clone()),
    )
    .await;
    {
        let mut fixture = first.lock().unwrap();
        fixture.owner = None;
        fixture.manage = false;
    }
    let view = data(&app, &cal_read, CAL_READ, read(calendar)).await;
    assert_eq!(view["canManageAccess"], false);
    assert_eq!(view["shares"], json!([]));
    invalid(
        &app,
        &cal_write,
        CAL_WRITE,
        write(calendar, publish.clone()),
    )
    .await;
    {
        let mut fixture = first.lock().unwrap();
        fixture.manage = true;
        fixture.ignore_shares = true;
    }
    assert!(data(&app, &cal_read, CAL_READ, read(calendar)).await["shares"].is_null());
    invalid(&app, &cal_write, CAL_WRITE, write(calendar, share.clone())).await;
    first.lock().unwrap().ignore_shares = false;
    invalid(
        &app,
        &cal_write,
        CAL_WRITE,
        write(
            calendar,
            change(
                "share",
                Some(&json!({"kind":"user","id":"unknown"})),
                Some("read-only"),
            ),
        ),
    )
    .await;
    assert_eq!(posted(), before);

    for (reader, read_tool, writer, write_tool, cid, path) in [
        (
            &cal_read, CAL_READ, &cal_write, CAL_WRITE, calendar, CALENDAR,
        ),
        (&card_read, CARD_READ, &card_write, CARD_WRITE, book, BOOK),
    ] {
        first
            .lock()
            .unwrap()
            .shares
            .get_mut(path)
            .unwrap()
            .insert("principal:principals/circles/opaque".into(), "read");
        let view = data(&app, reader, read_tool, read(cid)).await;
        assert_eq!(view["shares"], json!([]));
        assert_eq!(view["otherShares"], 1);
        for (operation, role) in [
            ("share", Some("read-only")),
            ("set-access", Some("read-write")),
            ("set-access", Some("read-only")),
            ("unshare", None),
        ] {
            let action = change(operation, Some(&user), role);
            let start = posted();
            let review = preview(&app, writer, write_tool, cid, &action).await;
            assert_eq!(posted(), start);
            let result = apply(&app, writer, write_tool, cid, &action, &review).await;
            assert_eq!(result["state"], "confirmed");
            assert_eq!(result["refresh"], "queued");
            assert_eq!(
                result["access"]["shares"],
                role.map_or_else(
                    || json!([]),
                    |role| json!([{"principal":user,"access":role}])
                )
            );
            assert_eq!(result["access"]["otherShares"], 1);
            assert_eq!(posted(), start + 1);
            assert_eq!(
                apply(&app, writer, write_tool, cid, &action, &review).await["state"],
                "stale"
            );
            assert_eq!(posted(), start + 1);
        }
    }
    assert_eq!(posted(), before + 8);
    for (operation, status) in [("publish", 202), ("unpublish", 200)] {
        let action = change(operation, None, None);
        let review = preview(&app, &cal_write, CAL_WRITE, calendar, &action).await;
        let result = apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review).await;
        assert_eq!(result["state"], "confirmed");
        assert_eq!(result["providerStatus"], status);
        assert_eq!(
            result["access"]["publication"]["published"],
            operation == "publish"
        );
        assert_eq!(
            result["access"]["publication"]["untrustedUrl"],
            if operation == "publish" {
                json!(format!("{a_url}{PUBLIC}"))
            } else {
                Value::Null
            }
        );
        assert_eq!(calls(&first, &second, "GET"), 0);
    }
    assert_eq!(generation(&db, svc).await.1, -1);
    let queue = app.db(None).await;
    assert!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM river_job WHERE kind='sync_dav' AND json_extract(args,'$.service_id')=?").bind(svc).fetch_one(&queue).await.unwrap()>=1);
    let action = change("share", Some(&group), Some("read-only"));
    let review = preview(&app, &cal_write, CAL_WRITE, calendar, &action).await;
    let before = posted();
    assert_eq!(
        apply(
            &app,
            &cal_write,
            CAL_WRITE,
            calendar,
            &change("share", Some(&group), Some("read-write")),
            &review
        )
        .await["state"],
        "stale"
    );
    assert_eq!(
        apply(&app, &cal_write, CAL_WRITE, another, &action, &review).await["state"],
        "stale"
    );
    let counts_before = counts();
    assert_eq!(
        apply(
            &app,
            &cal_write,
            CAL_WRITE,
            calendar,
            &action,
            &json!("invalid-token")
        )
        .await["state"],
        "stale"
    );
    assert_eq!(counts(), counts_before);
    assert_eq!(posted(), before);
    first
        .lock()
        .unwrap()
        .shares
        .get_mut(CALENDAR)
        .unwrap()
        .insert("principal:principals/users/test-race".into(), "read");
    assert_eq!(
        apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review).await["state"],
        "stale"
    );
    assert_eq!(posted(), before);
    let review = preview(&app, &cal_write, CAL_WRITE, calendar, &action).await;
    let (a, b) = tokio::join!(
        apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review),
        apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review)
    );
    assert_eq!(
        [string(&a["state"]), string(&b["state"])]
            .into_iter()
            .collect::<BTreeSet<_>>(),
        ["confirmed", "stale"].into()
    );
    assert_eq!(posted(), before + 1);
    assert_eq!(
        first.lock().unwrap().shares[CALENDAR]["principal:principals/groups/test-team"],
        "read"
    );
    let action = change("set-access", Some(&group), Some("read-write"));
    for (mode, expected, code, refresh) in [
        ("provider-stale", "stale", json!(412), "not-requested"),
        ("rejected", "rejected", json!(403), "not-requested"),
        ("incomplete", "uncertain", json!(207), "queued"),
        ("no-effect", "uncertain", json!(200), "queued"),
        ("lose-response", "uncertain", Value::Null, "queued"),
    ] {
        let before = posted();
        let review = preview(&app, &cal_write, CAL_WRITE, calendar, &action).await;
        first.lock().unwrap().mode = mode;
        let result = apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review).await;
        assert_eq!(result["state"], expected, "{mode}: {result}");
        assert_eq!(result["providerStatus"], code);
        assert_eq!(result["refresh"], refresh);
        assert_eq!(posted(), before + 1);
        if expected == "uncertain" {
            assert_eq!(
                apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review).await["state"],
                "stale"
            );
            assert_eq!(posted(), before + 1);
        }
    }
    {
        let mut fixture = first.lock().unwrap();
        fixture.mode = "";
        fixture.tag = None;
    }
    let remove = change("unshare", Some(&group), None);
    let review = preview(&app, &cal_write, CAL_WRITE, calendar, &remove).await;
    assert_eq!(
        apply(&app, &cal_write, CAL_WRITE, calendar, &remove, &review).await["state"],
        "confirmed"
    );
    assert!(
        first
            .lock()
            .unwrap()
            .remote
            .calls
            .iter()
            .rev()
            .find(|(method, _, _)| method == "POST")
            .unwrap()
            .2
            .is_none()
    );
    first.lock().unwrap().published = Some(format!("{b_url}{PUBLIC}"));
    assert!(data(&app, &cal_read, CAL_READ, read(calendar)).await["publication"].is_null());
    invalid(
        &app,
        &cal_write,
        CAL_WRITE,
        write(calendar, change("unpublish", None, None)),
    )
    .await;
    assert_eq!(calls(&first, &second, "GET"), 0);
    let (before, _) = generation(&db, svc).await;
    wait_refresh(&app, &db, svc, before).await;
    first.lock().unwrap().published = None;
    let action = change("share", Some(&group), Some("read-only"));
    let review = preview(&app, &cal_write, CAL_WRITE, calendar, &action).await;
    sqlx::query("CREATE TRIGGER reject_access_refresh BEFORE INSERT ON river_job WHEN NEW.kind='sync_dav' BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END").execute(&queue).await.unwrap();
    let result = apply(&app, &cal_write, CAL_WRITE, calendar, &action, &review).await;
    assert_eq!(result["state"], "confirmed");
    assert_eq!(result["refresh"], "scheduled");
    let (before, due) = generation(&db, svc).await;
    assert_eq!(due, -1);
    sqlx::query("DROP TRIGGER reject_access_refresh")
        .execute(&queue)
        .await
        .unwrap();
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    wait_refresh(&app, &db, svc, before).await;
}
