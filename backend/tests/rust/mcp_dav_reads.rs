use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    dav::{report, row},
    dav_remote::{
        ALL_SCOPES, CAL, CS, authorized, changed, register, seed_collection, tls_http, tls_origin,
        xml_with_ns,
    },
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, rpc, tool},
    oauth::tool_contract,
    openapi::{elements, members, names, strings},
    provider::HttpRequest,
    support::{App, string},
};

const FREE_BUSY: &str = "calendar_free_busy";
const CALENDAR: &str = "calendar_capabilities";
const CONTACTS: &str = "contacts_capabilities";

pub(crate) async fn listing(app: &App, token: &str) -> BTreeMap<String, Value> {
    let reply = rpc(app, token, "tools/list", Value::Null).await;
    elements(&reply["result"]["tools"])
        .iter()
        .map(|tool| (string(&tool["name"]).to_owned(), tool.clone()))
        .collect()
}

pub(crate) async fn data(app: &App, token: &str, name: &str, args: Value) -> Value {
    let reply = tool(app, token, name, args).await;
    reply
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{name}: {reply}"))
        .clone()
}

pub(crate) async fn invalid(app: &App, token: &str, name: &str, args: Value) {
    assert_eq!(
        tool(app, token, name, args).await["isError"],
        true,
        "{name}"
    );
}

fn freebusy_reply(request: HttpRequest, calls: &Mutex<Vec<(String, String, String)>>) -> Response {
    if !authorized(&request) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let path = request.uri.path();
    match request.method.as_str() {
        "OPTIONS" => {
            return (
                StatusCode::OK,
                [
                    ("allow", "OPTIONS, PROPFIND, REPORT"),
                    ("dav", "calendar-access"),
                ],
            )
                .into_response();
        }
        "PROPFIND" => {
            assert_eq!(request.headers["depth"], "0");
            return report([row(
                path,
                "<d:supported-report-set><d:supported-report><d:report><c:free-busy-query/></d:report></d:supported-report></d:supported-report-set>",
            )]);
        }
        "REPORT" => {}
        method => panic!("{method}"),
    }
    assert_eq!(request.headers["depth"], "1");
    assert_eq!(request.headers[header::ACCEPT], "text/calendar");
    assert_eq!(
        request.headers[header::CONTENT_TYPE],
        "application/xml; charset=utf-8"
    );
    assert!(!request.body.is_empty() && request.body.len() < 256);
    let xml = std::str::from_utf8(&request.body).unwrap();
    let mut reader = quick_xml::NsReader::from_str(xml);
    let mut range = None;
    let mut root = false;
    loop {
        let (namespace, event) = reader.read_resolved_event().unwrap();
        match event {
            quick_xml::events::Event::Start(node) | quick_xml::events::Event::Empty(node) => {
                assert_eq!(
                    namespace,
                    quick_xml::name::ResolveResult::Bound(quick_xml::name::Namespace(CAL))
                );
                match node.local_name().as_ref() {
                    "free-busy-query" => {
                        assert!(!root);
                        root = true;
                    }
                    "time-range" => {
                        assert!(root && range.is_none());
                        let attrs: BTreeMap<_, _> = node
                            .attributes()
                            .map(|attr| {
                                let attr = attr.unwrap();
                                (
                                    attr.key.as_ref().to_owned(),
                                    attr.normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                        .unwrap()
                                        .into_owned(),
                                )
                            })
                            .collect();
                        assert_eq!(
                            attrs.keys().map(String::as_str).collect::<Vec<_>>(),
                            ["end", "start"]
                        );
                        range = Some((attrs["start"].clone(), attrs["end"].clone()));
                    }
                    _ => panic!("unexpected free-busy XML element"),
                }
            }
            quick_xml::events::Event::Eof => break,
            _ => {}
        }
    }
    let (start, end) = range.unwrap();
    calls
        .lock()
        .unwrap()
        .push((path.into(), start.clone(), end.clone()));
    let lines = match path {
        "/denied/" => return StatusCode::FORBIDDEN.into_response(),
        "/hidden/" => return StatusCode::NOT_FOUND.into_response(),
        "/unsupported/" => return StatusCode::NOT_IMPLEMENTED.into_response(),
        "/later/" => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        "/redirect/" => {
            return (StatusCode::FOUND, [(header::LOCATION, "/periods/")]).into_response();
        }
        "/oversized/" => {
            return (StatusCode::OK, [(header::CONTENT_LENGTH, "1048577")]).into_response();
        }
        "/periods/" => &[
            "FREEBUSY:20270104T020000Z/20270104T022000Z",
            "FREEBUSY;FBTYPE=BUSY-TENTATIVE:20270104T023000Z/PT30M,\r\n 20270104T031000Z/PT30M",
            "FREEBUSY;FBTYPE=\"BUSY-UNAVAILABLE\":20270104T031500Z/+PT1H",
            "FREEBUSY;FBTYPE=X-RESOURCE-HELD:20270104T040000Z/PT20M",
            "FREEBUSY;FBTYPE=FREE:20270104T042000Z/20270104T043000Z",
            "REQUEST-STATUS:2.0;Accepted",
        ][..],
        "/bad-duration/" => &["FREEBUSY:20270104T020000Z/P30M"],
        "/reversed/" => &["FREEBUSY:20270104T020000Z/20270104T015900Z"],
        "/calendar-denied/" => &["REQUEST-STATUS:3.8;Unavailable"],
        _ => &[],
    };
    let mut rows = vec![
        "BEGIN:VCALENDAR".to_owned(),
        "VERSION:2.0".into(),
        "PRODID:-//Synthetic Test//EN".into(),
        "BEGIN:VFREEBUSY".into(),
        format!("DTSTART:{start}"),
        format!("DTEND:{end}"),
    ];
    rows.extend(lines.iter().map(|line| (*line).to_owned()));
    rows.push("END:VFREEBUSY".into());
    if path == "/duplicate-component/" {
        rows.extend(["BEGIN:VFREEBUSY".into(), "END:VFREEBUSY".into()]);
    }
    rows.extend(["END:VCALENDAR".into(), String::new()]);
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/calendar; charset=utf-8")],
        rows.join("\r\n"),
    )
        .into_response()
}

#[tokio::test]
async fn mcp_calendar_free_busy_models_time_windows_and_provider_outcomes() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let peer = tls_http({
        let calls = calls.clone();
        move |request| {
            let calls = calls.clone();
            async move { Some(freebusy_reply(request, &calls)) }
        }
    })
    .await;
    let base = tls_origin(&peer);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let cal = register(&app, &owner, "caldav", &format!("{base}/dav/")).await;
    let cards = register(&app, &owner, "carddav", &format!("{base}/carddav/")).await;
    let db = app.db(Some(&owner)).await;
    let calendar = seed_collection(&db, cal, &format!("{base}/periods/"), false).await;
    let contact = seed_collection(&db, cards, &format!("{base}/contacts/"), false).await;
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let wrong = oauth_access(&app, &owner, &client, &["calendar.write", "contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.read"]).await;
    let full = oauth_access(&app, &owner, &client, &ALL_SCOPES).await;
    let listing_reader = listing(&app, &reader).await;
    let def = &listing_reader[FREE_BUSY];
    assert_eq!(def["_meta"]["postroom/scope"], "calendar.read");
    assert_eq!(def["annotations"]["readOnlyHint"], true);
    assert_eq!(def["annotations"]["openWorldHint"], true);
    let fields = BTreeSet::from(["calendarId", "start", "end"]);
    assert_eq!(names(&def["inputSchema"]["properties"]), fields);
    assert_eq!(strings(&def["inputSchema"]["required"]), fields);
    assert!(!listing(&app, &wrong).await.contains_key(FREE_BUSY));
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    tool_contract(&app, &full, schemas).await;
    for model in ["CalendarFreeBusyArgs", "FreeBusyPeriod"] {
        for key in ["start", "end"] {
            assert_eq!(schemas[model]["properties"][key]["format"], "date-time");
        }
    }
    let default = json!({"calendarId":calendar,"start":"2027-01-03T22:30:00-03:30","end":"2027-01-04T05:30:00+01:00"});
    let denied = tool(&app, &wrong, FREE_BUSY, default.clone()).await;
    assert_eq!(denied["isError"], true);
    assert!(string(&denied["content"][0]["text"]).contains("needs calendar.read"));
    invalid(&app, &outsider, FREE_BUSY, default.clone()).await;
    for change in [
        json!({"calendarId":contact}),
        json!({"calendarId":0}),
        json!({"calendarId":1001}),
        json!({"start":"2027-01-04T04:30:00Z"}),
        json!({"start":"2027-01-04T02:00:00"}),
        json!({"start":"2027-01-04T02:00Z"}),
        json!({"start":"2027-02-29T02:00:00Z"}),
        json!({"start":"2024-01-01T00:00:00Z","end":"2025-01-02T00:00:00Z"}),
        json!({"start":"2027-01-04T03:00:00.2Z","end":"2027-01-04T03:00:00.10Z"}),
        json!({"start":"2027-01-04T02:00:00Z\" depth=\"5"}),
        json!({"body":"<c:calendar-query/>"}),
        json!({"url":base}),
        json!({"method":"POST"}),
        json!({"headers":{}}),
    ] {
        invalid(&app, &reader, FREE_BUSY, changed(&default, change)).await;
    }
    assert!(calls.lock().unwrap().is_empty());
    let result = data(&app, &reader, FREE_BUSY, default.clone()).await;
    assert_eq!(
        *calls.lock().unwrap(),
        [(
            "/periods/".into(),
            "20270104T020000Z".into(),
            "20270104T043000Z".into()
        )]
    );
    assert_eq!(result["status"], "reported");
    assert_eq!(result["providerStatus"], 200);
    assert!(result["problem"].is_null());
    assert_eq!(result["calendarStatuses"], json!(["2.0"]));
    assert_eq!(result["reportedStart"], result["start"]);
    assert_eq!(result["reportedEnd"], result["end"]);
    let periods: Vec<_> = elements(&result["periods"])
        .iter()
        .map(|period| {
            (
                string(&period["start"]),
                string(&period["end"]),
                string(&period["busyType"]),
            )
        })
        .collect();
    assert_eq!(
        periods,
        [
            ("2027-01-04T02:00:00Z", "2027-01-04T02:20:00Z", "BUSY"),
            (
                "2027-01-04T02:30:00Z",
                "2027-01-04T03:00:00Z",
                "BUSY-TENTATIVE"
            ),
            (
                "2027-01-04T03:10:00Z",
                "2027-01-04T03:40:00Z",
                "BUSY-TENTATIVE"
            ),
            (
                "2027-01-04T03:15:00Z",
                "2027-01-04T04:15:00Z",
                "BUSY-UNAVAILABLE"
            ),
            (
                "2027-01-04T04:00:00Z",
                "2027-01-04T04:20:00Z",
                "X-RESOURCE-HELD"
            ),
            ("2027-01-04T04:20:00Z", "2027-01-04T04:30:00Z", "FREE"),
        ]
    );
    let empty = seed_collection(&db, cal, &format!("{base}/empty/"), false).await;
    let leap = data(
        &app,
        &reader,
        FREE_BUSY,
        json!({"calendarId":empty,"start":"2024-01-01T00:00:00Z","end":"2025-01-01T00:00:00.000Z"}),
    )
    .await;
    assert_eq!(leap["status"], "reported");
    assert_eq!(leap["periods"], json!([]));
    let fractional=data(&app,&reader,FREE_BUSY,json!({"calendarId":empty,"start":"2027-01-04T03:00:00.10Z","end":"2027-01-04T03:00:00.2Z"})).await;
    assert_eq!(fractional["status"], "reported");
    assert_eq!(fractional["end"], "2027-01-04T03:00:01Z");
    assert_eq!(
        calls.lock().unwrap().last().unwrap(),
        &(
            "/empty/".into(),
            "20270104T030000Z".into(),
            "20270104T030001Z".into()
        )
    );
    for (path, code) in [
        ("/denied/", 403),
        ("/hidden/", 404),
        ("/unsupported/", 501),
        ("/later/", 503),
        ("/redirect/", 302),
    ] {
        let before = calls.lock().unwrap().len();
        let id = seed_collection(&db, cal, &format!("{base}{path}"), false).await;
        let reply = data(
            &app,
            &reader,
            FREE_BUSY,
            changed(&default, json!({"calendarId":id})),
        )
        .await;
        assert_eq!(calls.lock().unwrap().len(), before + 1);
        assert_eq!(
            reply["status"],
            if code == 403 { "denied" } else { "unavailable" }
        );
        assert_eq!(reply["providerStatus"], code);
        assert!(reply["periods"].is_null());
    }
    for path in [
        "/bad-duration/",
        "/duplicate-component/",
        "/reversed/",
        "/oversized/",
        "/calendar-denied/",
    ] {
        let id = seed_collection(&db, cal, &format!("{base}{path}"), false).await;
        let reply = data(
            &app,
            &reader,
            FREE_BUSY,
            changed(&default, json!({"calendarId":id})),
        )
        .await;
        assert_eq!(reply["providerStatus"], 200);
        assert!(reply["periods"].is_null());
        if path == "/calendar-denied/" {
            assert_eq!(reply["status"], "denied");
            assert_eq!(reply["problem"], "calendar-status");
            assert_eq!(reply["calendarStatuses"], json!(["3.8"]));
        } else {
            assert_eq!(reply["status"], "unavailable");
            assert_eq!(reply["problem"], "invalid-report");
        }
    }
    let cap = data(&app, &reader, CALENDAR, json!({"collectionId":calendar})).await;
    assert!(strings(&cap["postroomOperations"]).contains("query-provider-free-busy"));
    assert!(
        elements(&cap["detected"]["reports"])
            .contains(&json!({"namespace":CAL,"name":"free-busy-query"}))
    );
}

const CALENDAR_ROW: &str = r#"
<d:displayname>Fixture &amp; meetings</d:displayname>
<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
<d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write-content/></d:privilege></d:current-user-privilege-set>
<d:supported-report-set><d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>
<d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report></d:supported-report-set>
<d:sync-token>fixture-private-token</d:sync-token><d:owner><d:href>/principal/</d:href></d:owner>
<c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set>
<c:calendar-timezone>BEGIN:VCALENDAR</c:calendar-timezone><c:calendar-description>Fixture description</c:calendar-description>
<c:schedule-inbox-URL><d:href>/scheduling/inbox/</d:href></c:schedule-inbox-URL><c:schedule-outbox-URL/>
<c:calendar-user-address-set><d:href>mailto:fixture@example.test</d:href></c:calendar-user-address-set><s:invite/>
"#;
const CONTACT_ROW: &str = r#"
<d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>
<d:supported-report-set><d:supported-report><d:report><a:addressbook-query/></d:report></d:supported-report></d:supported-report-set>
<a:supported-address-data><a:address-data-type content-type="text/vcard" version="3.0"/>
<a:address-data-type content-type="text/vcard" version="4.0"/></a:supported-address-data>
"#;

fn cap_xml(path: &str, props: &[(&str, u16, &str)]) -> Response {
    let stats:String=props.iter().map(|(value,code,details)|
        format!("<d:propstat><d:prop>{value}</d:prop><d:status>HTTP/1.1 {code} Fixture</d:status>{details}</d:propstat>")).collect();
    xml_with_ns(
        &format!("xmlns:s=\"{CS}\""),
        [format!(
            "<d:response><d:href>{path}</d:href>{stats}</d:response>"
        )],
    )
}

fn capability_reply(request: HttpRequest, calls: &Mutex<Vec<(String, String)>>) -> Response {
    if !authorized(&request) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let path = request.uri.path();
    calls
        .lock()
        .unwrap()
        .push((request.method.to_string(), path.into()));
    if request.method.as_str() == "OPTIONS" {
        assert!(!request.headers.contains_key("depth"));
        assert!(request.body.is_empty());
        return if path.starts_with("/cards/") {
            (StatusCode::OK, [("dav", "addressbook")]).into_response()
        } else {
            (
                StatusCode::OK,
                [
                    ("allow", "GET, OPTIONS, PROPFIND, REPORT, ACL, MKCALENDAR"),
                    (
                        "dav",
                        "1, calendar-access, calendarserver-sharing, <urn:fixture:a,b>",
                    ),
                ],
            )
                .into_response()
        };
    }
    assert_eq!(request.method.as_str(), "PROPFIND");
    assert_eq!(request.headers["depth"], "0");
    let xml = std::str::from_utf8(&request.body).unwrap();
    match path {
        "/calendar-discovery/" => {
            assert!(xml.contains("current-user-principal"));
            report([row(
                path,
                "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>",
            )])
        }
        "/principal/" => {
            assert!(xml.contains("calendar-home-set"));
            report([row(
                path,
                "<c:calendar-home-set><d:href>/calendar/home/</d:href></c:calendar-home-set>",
            )])
        }
        "/calendar-multiple/" => report([row(
            path,
            "<c:calendar-home-set><d:href>/calendar/home/</d:href><d:href>/calendar/secondary/</d:href></c:calendar-home-set>",
        )]),
        "/cards/" if xml.contains("current-user-principal") => report([row(
            path,
            "<d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>",
        )]),
        _ => {
            let common = [
                "displayname",
                "resourcetype",
                "current-user-privilege-set",
                "supported-report-set",
                "sync-token",
                "owner",
                "invite",
            ];
            let specific = if path.starts_with("/cards/") {
                &["supported-address-data"][..]
            } else {
                &[
                    "supported-calendar-component-set",
                    "calendar-timezone",
                    "calendar-description",
                    "schedule-inbox-URL",
                    "schedule-outbox-URL",
                    "calendar-user-address-set",
                ]
            };
            for name in common.into_iter().chain(specific.iter().copied()) {
                assert!(xml.contains(name), "{name} in {xml}");
            }
            match path {
                _ if path.starts_with("/cards/")=>cap_xml(path,&[(CONTACT_ROW,200,""),("<d:sync-token/><s:invite/>",404,""),
                    ("<d:current-user-privilege-set/>",403,"<d:error><d:need-privileges/></d:error>"),("<d:owner/>",424,"")]),
                "/calendar/bad-href/"=>cap_xml("/unrelated/",&[(CALENDAR_ROW,200,"")]),
                "/calendar/bad-xml/"=>(StatusCode::MULTI_STATUS,"<!DOCTYPE d:multistatus [<!ENTITY fixture \"forbidden\">]><d:multistatus xmlns:d=\"DAV:\">&fixture;</d:multistatus>").into_response(),
                "/calendar/too-large/"=>(StatusCode::MULTI_STATUS,[(header::CONTENT_LENGTH,"4194305")]).into_response(),
                "/calendar/denied/"=>StatusCode::FORBIDDEN.into_response(),
                "/calendar/home/"=>cap_xml(path,&[(&CALENDAR_ROW.replace("<c:calendar/>",""),200,"")]),
                _=>cap_xml(path,&[(CALENDAR_ROW,200,"")]),
            }
        }
    }
}

#[tokio::test]
async fn mcp_dav_capabilities_probe_typed_properties_and_scope() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let peer = tls_http({
        let calls = calls.clone();
        move |request| {
            let calls = calls.clone();
            async move { Some(capability_reply(request, &calls)) }
        }
    })
    .await;
    let base = tls_origin(&peer);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let cal = register(
        &app,
        &owner,
        "caldav",
        &format!("{base}/calendar-discovery/"),
    )
    .await;
    let alternate = register(
        &app,
        &owner,
        "caldav",
        &format!("{base}/calendar-multiple/"),
    )
    .await;
    let cards = register(&app, &owner, "carddav", &format!("{base}/cards/")).await;
    let db = app.db(Some(&owner)).await;
    let calendar = seed_collection(&db, cal, &format!("{base}/calendar/meetings/"), true).await;
    let contact = seed_collection(&db, cards, &format!("{base}/cards/book/"), true).await;
    let foreign = seed_collection(
        &db,
        cal,
        &format!("https://localhost:{}/calendar/meetings/", peer.port),
        true,
    )
    .await;
    let nextcloud: i64 = sqlx::query_scalar(
        "INSERT INTO accounts(type,label,url) VALUES('nextcloud','Fixture',?) RETURNING id",
    )
    .bind(&base)
    .fetch_one(&db)
    .await
    .unwrap();
    sqlx::query("UPDATE accounts SET parent_id=? WHERE id=?")
        .bind(nextcloud)
        .bind(cards)
        .execute(&db)
        .await
        .unwrap();
    let client = oauth_client(&app).await;
    let cal_reader = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let card_reader = oauth_access(&app, &owner, &client, &["contacts.read"]).await;
    let full = oauth_access(&app, &owner, &client, &ALL_SCOPES).await;
    let outsider = oauth_access(&app, &other, &client, &["contacts.read", "calendar.read"]).await;
    for (token, name, omitted) in [
        (&cal_reader, CALENDAR, CONTACTS),
        (&card_reader, CONTACTS, CALENDAR),
    ] {
        let tools = listing(&app, token).await;
        assert!(!tools.contains_key(omitted));
        assert_eq!(tools[name]["annotations"]["readOnlyHint"], true);
        assert_eq!(tools[name]["annotations"]["openWorldHint"], true);
        assert_eq!(
            names(&tools[name]["inputSchema"]["properties"]),
            ["serviceId", "collectionId"].into_iter().collect()
        );
        invalid(&app, token, omitted, json!({})).await;
    }
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    tool_contract(&app, &full, schemas).await;
    assert_eq!(
        strings(&schemas["DavCapabilityProvider"]["enum"]),
        ["generic", "nextcloud"].into_iter().collect()
    );
    assert_eq!(
        strings(&schemas["Provider"]["enum"]),
        ["ollama", "openai"].into_iter().collect()
    );
    for (token, name, args) in [
        (&cal_reader, CALENDAR, json!({})),
        (
            &cal_reader,
            CALENDAR,
            json!({"serviceId":alternate,"collectionId":calendar}),
        ),
        (
            &cal_reader,
            CALENDAR,
            json!({"serviceId":cards,"collectionId":contact}),
        ),
        (&cal_reader, CALENDAR, json!({"collectionId":foreign})),
        (&card_reader, CONTACTS, json!({"serviceId":cal})),
        (&outsider, CALENDAR, json!({"collectionId":calendar})),
        (&outsider, CONTACTS, json!({"serviceId":cards})),
        (
            &cal_reader,
            CALENDAR,
            json!({"collectionId":calendar,"body":"<d:allprop/>"}),
        ),
        (
            &cal_reader,
            CALENDAR,
            json!({"url":base,"method":"OPTIONS","headers":{}}),
        ),
    ] {
        invalid(&app, token, name, args).await;
    }
    assert!(calls.lock().unwrap().is_empty());
    let full = data(
        &app,
        &cal_reader,
        CALENDAR,
        json!({"serviceId":cal,"collectionId":calendar}),
    )
    .await;
    for (key, value) in members(
        &json!({"kind":"caldav","provider":"generic","collectionId":calendar,"target":"collection"}),
    ) {
        assert_eq!(&full[key], value);
    }
    let found = &full["detected"];
    assert_eq!(found["optionsStatus"], 200);
    assert_eq!(found["propfindStatus"], 207);
    assert!(BTreeSet::from(["ACL", "MKCALENDAR"]).is_subset(&strings(&found["methods"])));
    assert!(
        BTreeSet::from(["<urn:fixture:a,b>", "calendarserver-sharing"])
            .is_subset(&strings(&found["extensions"]))
    );
    assert_eq!(found["reportsSharingInvites"], true);
    let namespaced = |key: &str| {
        elements(&found[key])
            .iter()
            .map(|item| (string(&item["namespace"]), string(&item["name"])))
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(
        namespaced("privileges"),
        [("DAV:", "read"), ("DAV:", "write-content")]
            .into_iter()
            .collect()
    );
    assert_eq!(
        namespaced("reports"),
        [(CAL, "calendar-query"), ("DAV:", "sync-collection")]
            .into_iter()
            .collect()
    );
    assert!(
        elements(&found["properties"])
            .iter()
            .all(|item| item["state"] == "reported" && item["status"] == 200)
    );
    assert_eq!(
        found["kindSpecific"],
        json!({"kind":"calendar","capabilities":{"components":["VEVENT","VTODO"],"description":"Fixture description",
        "hasTimezone":true,"hasScheduleInbox":true,"hasScheduleOutbox":false,"hasUserAddresses":true}})
    );
    assert!(!strings(&full["postroomOperations"]).contains("ACL"));
    assert!(strings(&full["postroomOperations"]).contains("create-objects"));
    assert!(!full.to_string().contains("fixture-private-token"));
    assert!(!full.to_string().contains("@example.test"));
    let partial = data(
        &app,
        &card_reader,
        CONTACTS,
        json!({"collectionId":contact}),
    )
    .await;
    assert_eq!(partial["kind"], "carddav");
    assert_eq!(partial["provider"], "nextcloud");
    let found = &partial["detected"];
    assert!(found["methods"].is_null());
    assert_eq!(found["extensions"], json!(["addressbook"]));
    let statuses: BTreeMap<_, _> = elements(&found["properties"])
        .iter()
        .map(|item| {
            (
                string(&item["property"]["name"]),
                (string(&item["state"]), item["status"].as_i64()),
            )
        })
        .collect();
    for (name, state, status) in [
        ("current-user-privilege-set", "denied", Some(403)),
        ("sync-token", "missing", Some(404)),
        ("owner", "unknown", Some(424)),
        ("displayname", "unknown", None),
    ] {
        assert_eq!(statuses[name], (state, status));
    }
    assert!(found["privileges"].is_null());
    assert_eq!(found["reportsSharingInvites"], false);
    assert_eq!(
        found["kindSpecific"]["capabilities"]["addressData"],
        json!([{"contentType":"text/vcard","version":"3.0"},{"contentType":"text/vcard","version":"4.0"}])
    );
    assert!(strings(&partial["postroomOperations"]).contains("apply-reviewed-contact-merge"));
    let before = calls.lock().unwrap().len();
    let home = data(&app, &cal_reader, CALENDAR, json!({"serviceId":cal})).await;
    assert_eq!(home["target"], "home");
    assert!(home["collectionId"].is_null());
    {
        let peer = calls.lock().unwrap();
        assert_eq!(
            peer[before..before + 2],
            [
                ("PROPFIND".into(), "/calendar-discovery/".into()),
                ("PROPFIND".into(), "/principal/".into())
            ]
        );
        assert_eq!(
            peer[before + 2..].iter().cloned().collect::<BTreeSet<_>>(),
            [
                ("OPTIONS".into(), "/calendar/home/".into()),
                ("PROPFIND".into(), "/calendar/home/".into())
            ]
            .into_iter()
            .collect()
        );
    }
    assert_eq!(
        data(&app, &card_reader, CONTACTS, json!({})).await["target"],
        "collection"
    );
    let before = calls.lock().unwrap().len();
    invalid(&app, &cal_reader, CALENDAR, json!({"serviceId":alternate})).await;
    assert_eq!(
        calls.lock().unwrap()[before..],
        [("PROPFIND".into(), "/calendar-multiple/".into())]
    );
    for path in [
        "/calendar/bad-href/",
        "/calendar/bad-xml/",
        "/calendar/too-large/",
    ] {
        let id = seed_collection(&db, cal, &format!("{base}{path}"), true).await;
        invalid(&app, &cal_reader, CALENDAR, json!({"collectionId":id})).await;
    }
    let id = seed_collection(&db, cal, &format!("{base}/calendar/denied/"), true).await;
    let denied = data(&app, &cal_reader, CALENDAR, json!({"collectionId":id})).await;
    assert_eq!(denied["detected"]["propfindStatus"], 403);
    assert!(
        elements(&denied["detected"]["properties"])
            .iter()
            .all(|item| item["state"] == "unknown" && item["status"].is_null())
    );
}

const CAL_READ: &str = "calendar_dav_read";
const CARD_READ: &str = "contacts_dav_read";

fn dav_read_reply(request: HttpRequest, base: &str) -> Response {
    use crate::dav::{BOOK, CALENDAR, CARD, MAIN_EVENT, ORIGINAL, PERSON, collection, etag};
    if !authorized(&request) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let path = request.uri.path();
    let redirect = format!(
        "{}/must-not-be-contacted",
        base.replace("127.0.0.1", "localhost")
    );
    let root = || {
        let mut reader = quick_xml::NsReader::from_reader(request.body.as_ref());
        loop {
            let (namespace, event) = reader.read_resolved_event().unwrap();
            match event {
                quick_xml::events::Event::Start(node) => {
                    let quick_xml::name::ResolveResult::Bound(ns) = namespace else {
                        panic!("missing XML namespace")
                    };
                    return (ns.0.to_owned(), node.local_name().as_ref().to_owned());
                }
                quick_xml::events::Event::Eof => panic!("missing XML root"),
                _ => {}
            }
        }
    };
    match request.method.as_str() {
        "OPTIONS" => {
            assert!(matches!(
                path,
                CALENDAR | BOOK | "/homes/calendar/" | "/homes/contacts/"
            ));
            assert!(!request.headers.contains_key("depth"));
            (
                StatusCode::OK,
                [("Allow", "OPTIONS, PROPFIND, REPORT, GET"), ("DAV", "1")],
            )
                .into_response()
        }
        "PROPFIND" => {
            assert_eq!(root(), ("DAV:".into(), "propfind".into()));
            let text = std::str::from_utf8(&request.body).unwrap();
            let discovery = text.contains("current-user-principal");
            let depth = &request.headers["depth"];
            match path {
                "/calendar-root/" | "/contacts-root/" => {
                    assert!(discovery);
                    assert_eq!(depth, "0");
                    let (property, home) = if path == "/calendar-root/" {
                        ("c:calendar-home-set", "/homes/calendar/")
                    } else {
                        ("a:addressbook-home-set", "/homes/contacts/")
                    };
                    report([row(
                        path,
                        &format!("<{property}><d:href>{home}</d:href></{property}>"),
                    )])
                }
                "/homes/calendar/" | "/homes/contacts/" if discovery => {
                    assert_eq!(depth, "1");
                    let mut rows = vec![collection(path, "", "", false)];
                    if path == "/homes/calendar/" {
                        rows.push(collection(
                            CALENDAR,
                            "<c:calendar/>",
                            "Work &amp; home",
                            true,
                        ));
                        rows.push(collection(
                            "/homes/calendar/unindexed/",
                            "<c:calendar/>",
                            "Unindexed",
                            false,
                        ));
                    } else {
                        rows.push(collection(BOOK, "<a:addressbook/>", "People", false));
                    }
                    report(rows)
                }
                CALENDAR | BOOK | "/homes/calendar/" | "/homes/contacts/" => {
                    assert!(!discovery && text.contains("supported-report-set"));
                    assert_eq!(depth, "0");
                    report([collection(path, "", "Fixture collection", false)])
                }
                MAIN_EVENT | PERSON => {
                    assert_eq!(depth, "0");
                    for key in [
                        "displayname",
                        "getetag",
                        "getcontenttype",
                        "getcontentlength",
                    ] {
                        assert!(text.contains(key));
                    }
                    let (mime, raw) = if path == MAIN_EVENT {
                        ("text/calendar", ORIGINAL)
                    } else {
                        ("text/vcard", CARD)
                    };
                    report([row(
                        path,
                        &format!(
                            "<d:displayname>Fixture object</d:displayname><d:getcontenttype>{mime}</d:getcontenttype><d:getcontentlength>{}</d:getcontentlength><d:getetag>W/&quot;metadata&quot;</d:getetag>",
                            raw.len()
                        ),
                    )])
                }
                "/bad-redirect/" => {
                    (StatusCode::FOUND, [(header::LOCATION, redirect)]).into_response()
                }
                _ if path.ends_with("/large-properties.ics") => (
                    StatusCode::MULTI_STATUS,
                    [(header::CONTENT_LENGTH, "4194305")],
                )
                    .into_response(),
                _ if path.ends_with("/wrong-properties.ics") => {
                    report([etag(MAIN_EVENT, "unrelated-object")])
                }
                _ => panic!("unexpected PROPFIND {path}"),
            }
        }
        "REPORT" => {
            assert_eq!(request.headers["depth"], "1");
            assert_eq!(
                root(),
                if path == BOOK {
                    (crate::dav_remote::CARD.into(), "addressbook-query".into())
                } else {
                    (CAL.into(), "calendar-query".into())
                }
            );
            match path {
                CALENDAR => report(std::iter::once(etag(MAIN_EVENT, "remote-cal")).chain(
                    (0..110).map(|id| etag(&format!("{CALENDAR}item-{id}.ics"), "unknown")),
                )),
                BOOK => report([etag(PERSON, "remote-card")]),
                "/homes/calendar/bad-report/" => report([etag(MAIN_EVENT, "outside-collection")]),
                _ => panic!("unexpected REPORT {path}"),
            }
        }
        "GET" => {
            assert!(!request.headers.contains_key("depth"));
            assert!(!request.headers.contains_key(header::IF_MATCH));
            match path {
                MAIN_EVENT => ([(header::ETAG, "\"remote-cal\"")], ORIGINAL).into_response(),
                PERSON => ([(header::ETAG, "\"remote-card\"")], CARD).into_response(),
                _ if path.ends_with("/large.ics") => {
                    (StatusCode::OK, [(header::CONTENT_LENGTH, "262145")]).into_response()
                }
                _ if path.ends_with("/redirect.ics") => {
                    (StatusCode::FOUND, [(header::LOCATION, redirect)]).into_response()
                }
                _ if path.ends_with("/wrong-format.ics") => CARD.into_response(),
                _ => panic!("unexpected GET {path}"),
            }
        }
        _ => panic!("unexpected {} {path}", request.method),
    }
}

fn properties(kind: &str, id: i64) -> Value {
    json!({"operation":"properties","target":{"kind":kind,"id":id}})
}

#[tokio::test]
async fn mcp_dav_discovery_properties_inventory_exports_and_remote_boundaries() {
    use crate::{
        dav::{BOOK, CALENDAR, CARD, MAIN_EVENT, ORIGINAL, PERSON},
        dav_remote::seed_object,
    };
    let calls = Arc::new(Mutex::new(Vec::new()));
    let provider_calls = calls.clone();
    let peer = tls_http(move |request| {
        let calls = provider_calls.clone();
        async move {
            let authority = request.headers[header::HOST].to_str().unwrap();
            let base = format!("https://{authority}");
            calls
                .lock()
                .unwrap()
                .push((request.method.to_string(), request.uri.path().to_owned()));
            Some(dav_read_reply(request, &base))
        }
    })
    .await;
    let base = tls_origin(&peer);
    let trap = format!(
        "{}/must-not-be-contacted",
        base.replace("127.0.0.1", "localhost")
    );
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let calendar = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let contacts = oauth_access(&app, &owner, &client, &["contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.read", "contacts.read"]).await;
    let cal = register(&app, &owner, "caldav", &format!("{base}/calendar-root/")).await;
    let card = register(&app, &owner, "carddav", &format!("{base}/contacts-root/")).await;
    let redirect = register(&app, &owner, "caldav", &format!("{base}/bad-redirect/")).await;
    let db = app.db(Some(&owner)).await;
    let cal_coll = seed_collection(&db, cal, &format!("{base}{CALENDAR}"), true).await;
    let card_coll = seed_collection(&db, card, &format!("{base}{BOOK}"), true).await;
    let cal_object = seed_object(
        &db,
        cal_coll,
        &format!("{base}{MAIN_EVENT}"),
        "\"stale\"",
        ORIGINAL,
    )
    .await;
    let card_object = seed_object(
        &db,
        card_coll,
        &format!("{base}{PERSON}"),
        "\"stale\"",
        CARD,
    )
    .await;
    let cross_origin = seed_collection(&db, cal, &trap, true).await;
    let outside = seed_object(
        &db,
        cal_coll,
        &format!("{base}{PERSON}"),
        "\"stale\"",
        ORIGINAL,
    )
    .await;
    let foreign = seed_object(&db, cal_coll, &trap, "\"stale\"", ORIGINAL).await;
    let bad_inventory = seed_collection(
        &db,
        cal,
        &format!("{base}/homes/calendar/bad-report/"),
        true,
    )
    .await;
    for (token, name, omitted, scope) in [
        (&calendar, CAL_READ, CARD_READ, "calendar.read"),
        (&contacts, CARD_READ, CAL_READ, "contacts.read"),
    ] {
        let tools = listing(&app, token).await;
        assert!(!tools.contains_key(omitted));
        let def = &tools[name];
        assert_eq!(def["_meta"]["postroom/scope"], scope);
        for hint in ["readOnlyHint", "idempotentHint", "openWorldHint"] {
            assert_eq!(def["annotations"][hint], true);
        }
        let operations: BTreeMap<_, _> = elements(&def["inputSchema"]["oneOf"])
            .iter()
            .map(|op| {
                (
                    string(&op["properties"]["operation"]["const"]),
                    strings(&op["required"]),
                )
            })
            .collect();
        assert_eq!(
            operations,
            BTreeMap::from([
                ("discover", BTreeSet::from(["operation", "serviceId"])),
                ("properties", BTreeSet::from(["operation", "target"])),
                ("inventory", BTreeSet::from(["operation", "collectionId"])),
                ("export", BTreeSet::from(["operation", "objectId"])),
            ])
        );
        let targets = &def["inputSchema"]["$defs"]["DavReadTarget"]["oneOf"];
        assert_eq!(
            elements(targets)
                .iter()
                .map(|t| string(&t["properties"]["kind"]["const"]))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from(["service", "collection", "object"])
        );
        let output: BTreeMap<_, _> = elements(&def["outputSchema"]["oneOf"])
            .iter()
            .map(|op| (string(&op["properties"]["operation"]["const"]), op))
            .collect();
        assert_eq!(
            output.keys().collect::<Vec<_>>(),
            operations.keys().collect::<Vec<_>>()
        );
        assert_eq!(
            output["export"]["properties"]["untrustedContent"]["maxLength"],
            262144
        );
        assert_eq!(
            output["inventory"]["properties"]["objects"]["maxItems"],
            100
        );
        invalid(
            &app,
            token,
            omitted,
            json!({"operation":"discover","serviceId":cal}),
        )
        .await;
    }
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    for name in [CAL_READ, CARD_READ] {
        let variant = elements(&schemas["ToolCallParams"]["oneOf"])
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            variant["properties"]["arguments"]["$ref"],
            "#/components/schemas/DavReadRequest"
        );
    }
    assert!(
        elements(&schemas["ToolData"]["anyOf"])
            .contains(&json!({"$ref":"#/components/schemas/DavReadResult"}))
    );
    let before = calls.lock().unwrap().len();
    for (token, name, args) in [
        (
            &calendar,
            CAL_READ,
            json!({"operation":"discover","serviceId":card}),
        ),
        (&contacts, CARD_READ, properties("collection", cal_coll)),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"export","objectId":card_object}),
        ),
        (&contacts, CARD_READ, properties("object", cal_object)),
        (
            &outsider,
            CAL_READ,
            json!({"operation":"discover","serviceId":cal}),
        ),
        (
            &outsider,
            CARD_READ,
            json!({"operation":"inventory","collectionId":card_coll}),
        ),
        (
            &outsider,
            CAL_READ,
            json!({"operation":"export","objectId":cal_object}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"inventory","collectionId":cross_origin}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"export","objectId":foreign}),
        ),
        (&calendar, CAL_READ, properties("object", outside)),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"export","objectId":0}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"report","collectionId":cal_coll}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"export","objectId":cal_object,"headers":{}}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"discover","serviceId":cal,"url":trap}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"inventory","collectionId":cal_coll,"body":"<allprop/>"}),
        ),
        (
            &calendar,
            CAL_READ,
            json!({"operation":"properties","target":{"kind":"object","id":cal_object,"method":"DELETE"}}),
        ),
    ] {
        invalid(&app, token, name, args).await;
    }
    assert_eq!(calls.lock().unwrap().len(), before);
    let discovery = data(
        &app,
        &calendar,
        CAL_READ,
        json!({"operation":"discover","serviceId":cal}),
    )
    .await;
    assert_eq!(
        discovery,
        json!({"operation":"discover","kind":"caldav","serviceId":cal,"truncated":false,"collections":[
            {"collectionId":cal_coll,"name":"Work & home","color":null,"writable":true},
            {"collectionId":null,"name":"Unindexed","color":null,"writable":false}
        ]})
    );
    assert_eq!(
        data(
            &app,
            &contacts,
            CARD_READ,
            json!({"operation":"discover","serviceId":card})
        )
        .await["collections"][0]["collectionId"],
        card_coll
    );
    assert_eq!(
        data(&app, &calendar, CAL_READ, properties("service", cal)).await["untrustedProperties"]["target"],
        "home"
    );
    for (token, name, collection, id, format, mime, etag, raw, len) in [
        (
            &calendar,
            CAL_READ,
            cal_coll,
            cal_object,
            "icalendar",
            "text/calendar",
            "\"remote-cal\"",
            ORIGINAL,
            100,
        ),
        (
            &contacts,
            CARD_READ,
            card_coll,
            card_object,
            "vcard",
            "text/vcard",
            "\"remote-card\"",
            CARD,
            1,
        ),
    ] {
        assert_eq!(
            data(&app, token, name, properties("collection", collection)).await["untrustedProperties"]
                ["detected"]["displayName"],
            "Fixture collection"
        );
        let p = &data(&app, token, name, properties("object", id)).await["untrustedProperties"];
        assert_eq!(p["etag"], "W/\"metadata\"");
        assert_eq!(p["contentType"], mime);
        assert_eq!(p["contentLength"], raw.len());
        assert_eq!(p["propfindStatus"], 207);
        assert_eq!(elements(&p["properties"]).len(), 4);
        assert!(
            elements(&p["properties"])
                .iter()
                .all(|value| value["state"] == "reported")
        );
        let inventory = data(
            &app,
            token,
            name,
            json!({"operation":"inventory","collectionId":collection}),
        )
        .await;
        assert_eq!(inventory["objects"][0], json!({"objectId":id,"etag":etag}));
        assert_eq!(inventory["truncated"], name == CAL_READ);
        assert_eq!(elements(&inventory["objects"]).len(), len);
        assert_eq!(
            data(
                &app,
                token,
                name,
                json!({"operation":"export","objectId":id})
            )
            .await,
            json!({"operation":"export","objectId":id,"format":format,"etag":etag,"untrustedContent":raw})
        );
        let cached: String = sqlx::query_scalar("SELECT etag FROM items WHERE id=?")
            .bind(id)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(cached, "\"stale\"");
    }
    let mut errors = vec![
        json!({"operation":"discover","serviceId":redirect}),
        json!({"operation":"inventory","collectionId":bad_inventory}),
    ];
    for kind in [
        "large",
        "redirect",
        "wrong-format",
        "large-properties",
        "wrong-properties",
    ] {
        let id = seed_object(
            &db,
            cal_coll,
            &format!("{base}{CALENDAR}{kind}.ics"),
            "\"stale\"",
            ORIGINAL,
        )
        .await;
        errors.push(if kind.ends_with("properties") {
            properties("object", id)
        } else {
            json!({"operation":"export","objectId":id})
        });
    }
    for args in errors {
        let error = tool(&app, &calendar, CAL_READ, args).await;
        assert_eq!(error["isError"], true, "{error}");
        assert!(error.get("structuredContent").is_none());
        assert!(!string(&error["content"][0]["text"]).contains("localhost"));
    }
    let calls = calls.lock().unwrap();
    assert!(
        calls
            .iter()
            .all(|(_, path)| path != "/must-not-be-contacted")
    );
    assert_eq!(
        calls
            .iter()
            .map(|(method, _)| method.as_str())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from(["GET", "OPTIONS", "PROPFIND", "REPORT"])
    );
}
