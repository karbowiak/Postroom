use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    mcp::{oauth_access, oauth_client, rpc, tool},
    openapi::{elements, names},
    provider::{HOST, HttpRequest, Peer},
    support::{App, Process, User, eventually, response, string},
};

pub const SERVICES: &str = "/api/accounts";
pub(crate) const CALENDAR: &str = "/homes/calendar/work/";
pub(crate) const OTHER: &str = "/homes/calendar/other/";
pub(crate) const BOOK: &str = "/homes/contacts/personal/";
pub(crate) const MAIN_EVENT: &str = "/homes/calendar/work/main.ics";
const EXTRA_EVENT: &str = "/homes/calendar/work/extra.ics";
pub(crate) const PERSON: &str = "/homes/contacts/personal/person.vcf";
pub(crate) const ORIGINAL: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:planning\r\nDTSTART;VALUE=DATE:20261207\r\nDTEND;VALUE=DATE:20261208\r\nSUMMARY:Original planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
pub(crate) const CARD: &str = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:person\r\nFN:Åse Example\r\nEMAIL:ase@example.test\r\nX-UNKNOWN:preserved\r\nEND:VCARD\r\n";
pub(crate) const USERNAME: &str = "example-fixture";
pub(crate) const PASSWORD: &str = "disposable-fixture-password";
const TIMEOUT: Duration = Duration::from_secs(40);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Original,
    IncompleteDiscovery,
    PartialReport,
    MissingObject,
    Updated,
    Empty,
}

pub(crate) struct DavState {
    mode: Mutex<Mode>,
    calls: Mutex<BTreeMap<(String, String), usize>>,
    trap: String,
}

pub(crate) fn row(href: &str, props: &str) -> String {
    format!(
        "<d:response><d:href>{href}</d:href><d:propstat><d:prop>{props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
    )
}

pub(crate) fn collection(href: &str, kind: &str, label: &str, writable: bool) -> String {
    let rights = if writable {
        "<d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>"
    } else {
        ""
    };
    row(
        href,
        &format!(
            "<d:resourcetype><d:collection/>{kind}</d:resourcetype><d:displayname>{label}</d:displayname>{rights}"
        ),
    )
}

pub(crate) fn etag(href: &str, tag: &str) -> String {
    row(href, &format!("<d:getetag>&quot;{tag}&quot;</d:getetag>"))
}

pub(crate) fn report(rows: impl IntoIterator<Item = String>) -> Response {
    let rows: String = rows.into_iter().collect();
    (
        StatusCode::MULTI_STATUS,
        [(header::CONTENT_TYPE, "application/xml")],
        format!(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav">{rows}</d:multistatus>"#),
    ).into_response()
}

impl DavState {
    pub(crate) async fn start(trap: String) -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            mode: Mutex::new(Mode::Original),
            calls: Mutex::new(BTreeMap::new()),
            trap,
        });
        let peer = Peer::http({
            let state = state.clone();
            move |request| {
                let state = state.clone();
                async move { state.reply(request) }
            }
        })
        .await;
        (peer, state)
    }

    fn count(&self, method: &str, path: &str) -> usize {
        *self
            .calls
            .lock()
            .unwrap()
            .get(&(method.into(), path.into()))
            .unwrap_or(&0)
    }

    fn set(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }

    fn reply(&self, request: HttpRequest) -> Response {
        let encoded = STANDARD.encode(format!("{USERNAME}:{PASSWORD}"));
        if request
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            != Some(&format!("Basic {encoded}"))
        {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let mode = *self.mode.lock().unwrap();
        let path = request.uri.path();
        let method = request.method.as_str();
        *self
            .calls
            .lock()
            .unwrap()
            .entry((method.into(), path.into()))
            .or_default() += 1;
        match method {
            "PROPFIND" => self.discover(request, mode),
            "REPORT" => Self::inventory(request, mode),
            "GET" => Self::object(request, mode),
            _ => panic!("unexpected DAV method {method}"),
        }
    }

    fn discover(&self, request: HttpRequest, mode: Mode) -> Response {
        let body = std::str::from_utf8(&request.body).unwrap();
        assert!(body.contains("current-user-principal"));
        let path = request.uri.path();
        match path {
            "/dav/" => report([row(
                path,
                "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>",
            )]),
            "/principal/" => report([row(
                path,
                "<c:calendar-home-set><d:href>/homes/calendar/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/homes/contacts/</d:href></a:addressbook-home-set>",
            )]),
            "/homes/calendar/" => {
                assert_eq!(request.headers["depth"], "1");
                let mut rows = vec![
                    collection(path, "", "", false),
                    collection(CALENDAR, "<c:calendar/>", "Work &amp; home", true).replace(
                        "</d:prop>",
                        &format!(
                            "<d:sync-token>{}</d:sync-token></d:prop>",
                            if mode == Mode::Original {
                                "snapshot-1"
                            } else {
                                "snapshot-2"
                            }
                        ),
                    ),
                ];
                if mode == Mode::IncompleteDiscovery {
                    rows.push("<d:error><d:number-of-matches-within-limits/></d:error>".into());
                } else if mode != Mode::Empty {
                    rows.push(collection(OTHER, "<c:calendar/>", "Other", false));
                }
                report(rows)
            }
            "/homes/contacts/" => report([
                collection(path, "", "", false),
                collection(BOOK, "<a:addressbook/>", "People", false),
            ]),
            "/unsafe/" => (
                StatusCode::MOVED_PERMANENTLY,
                [(header::LOCATION, self.trap.as_str())],
            )
                .into_response(),
            _ if path.starts_with("/.well-known/") => {
                (StatusCode::FOUND, [(header::LOCATION, "/dav/")]).into_response()
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }

    fn inventory(request: HttpRequest, mode: Mode) -> Response {
        let body = std::str::from_utf8(&request.body).unwrap();
        match request.uri.path() {
            CALENDAR => {
                assert!(body.contains("calendar-query"));
                assert_eq!(request.headers["depth"], "1");
                let rows = match mode {
                    Mode::Empty => vec![],
                    Mode::MissingObject | Mode::Updated => vec![etag(MAIN_EVENT, "rev2")],
                    Mode::PartialReport => vec![
                        etag(MAIN_EVENT, "rev1"),
                        format!(
                            "<d:response><d:href>{EXTRA_EVENT}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>"
                        ),
                    ],
                    _ => vec![etag(MAIN_EVENT, "rev1"), etag(EXTRA_EVENT, "rev1")],
                };
                report(rows)
            }
            OTHER => report([]),
            BOOK => {
                assert!(body.contains("addressbook-query"));
                report([etag(PERSON, "rev1")])
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }

    fn object(request: HttpRequest, mode: Mode) -> Response {
        let (tag, content) = match request.uri.path() {
            MAIN_EVENT if mode == Mode::Updated => {
                ("\"rev2\"", ORIGINAL.replace("Original", "Updated"))
            }
            MAIN_EVENT if mode != Mode::MissingObject => ("\"rev1\"", ORIGINAL.into()),
            EXTRA_EVENT => (
                "\"rev1\"",
                ORIGINAL
                    .replace("UID:planning", "UID:other")
                    .replace("Original planning", "Extra"),
            ),
            PERSON => {
                let tag = if request.headers[header::ACCEPT_ENCODING] == "identity" {
                    "\"rev1\""
                } else {
                    "W/\"rev1\""
                };
                (tag, CARD.into())
            }
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        if request.headers[header::IF_MATCH] == tag {
            (StatusCode::OK, [(header::ETAG, tag)], content).into_response()
        } else {
            StatusCode::PRECONDITION_FAILED.into_response()
        }
    }
}

pub async fn connect(
    app: &App,
    user: &User,
    peer: &Peer,
    kind: &str,
    url_path: &str,
    expected: u16,
) -> Value {
    assert_eq!(expected, 201);
    let id =
        crate::dav_remote::register(app, user, kind, &format!("{}{url_path}", peer.origin())).await;
    json!({"type":kind, "id":id})
}

fn sync_path(service: i64) -> String {
    format!("/api/accounts/{service}/dav-sync-runs")
}

pub async fn schedule(app: &App, owner: &User, service: i64) -> i64 {
    let reply: Value = response(
        app.mutation(Method::POST, &sync_path(service), Some(owner)),
        202,
    )
    .await
    .json()
    .await
    .unwrap();
    reply["job_id"].as_i64().unwrap()
}

pub async fn wait(app: &App, owner: &User, service: i64, job: i64) {
    let path = sync_path(service);
    eventually(&format!("DAV job {job}"), TIMEOUT, || async {
        let records = app.get(&path, Some(owner), 200).await;
        let record = elements(&records).iter().find(|row| row["job_id"] == job)?;
        assert!(
            !matches!(string(&record["state"]), "cancelled" | "discarded"),
            "{record}"
        );
        (record["state"] == "completed").then_some(())
    })
    .await;
}

async fn error(app: &App, owner: &User, service: i64) -> String {
    eventually("DAV provider failure", TIMEOUT, || async {
        let services = app.get(SERVICES, Some(owner), 200).await;
        let failed = elements(&services)
            .iter()
            .find(|row| row["id"] == service)?;
        failed["lastError"]
            .as_str()
            .filter(|error| !error.is_empty())
            .map(str::to_owned)
    })
    .await
}

#[tokio::test]
async fn dav_discovery_queue_and_cache_reconciliation() {
    let trap_calls = Arc::new(AtomicUsize::new(0));
    let trap = Peer::http({
        let calls = trap_calls.clone();
        move |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::BAD_REQUEST.into_response() }
        }
    })
    .await;
    let (peer, state) = DavState::start(format!("{}/trap", trap.origin())).await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    app.get(SERVICES, None, 401).await;
    let spec = app.get("/openapi.json", None, 200).await;
    for path in [SERVICES, "/api/events", "/api/contacts"] {
        assert_eq!(
            spec["paths"][path]["get"]["security"],
            json!([{"session":[]}])
        );
    }
    app.write(Method::POST, SERVICES, Some(&alice), json!({"type":"caldav","label":"Bad URL","url":format!("{}/?unsafe=1",peer.origin()),"username":USERNAME,"password":PASSWORD}),400).await;
    let cal = connect(&app, &alice, &peer, "caldav", "/", 201).await;
    let card = connect(&app, &alice, &peer, "carddav", "/", 201).await;
    assert_eq!(cal["type"], "caldav");
    assert_eq!(card["type"], "carddav");
    let cal = cal["id"].as_i64().unwrap();
    let card = card["id"].as_i64().unwrap();
    for service in elements(&app.get(SERVICES, Some(&alice), 200).await) {
        for secret in ["credentials", "password", "secret"] {
            assert!(service.get(secret).is_none());
        }
    }
    assert_eq!(app.get(SERVICES, Some(&bob), 200).await, json!([]));
    response(app.mutation(Method::POST, &sync_path(cal), Some(&bob)), 404).await;
    app.get(&sync_path(cal), Some(&bob), 404).await;

    for account in [cal, card] {
        let first = schedule(&app, &alice, account).await;
        assert_eq!(schedule(&app, &alice, account).await, first);
    }
    let mut jobs = Vec::new();
    for service in [cal, card] {
        let history = app.get(&sync_path(service), Some(&alice), 200).await;
        let [record] = elements(&history) else {
            panic!("{history}")
        };
        jobs.push(record["job_id"].as_i64().unwrap());
    }
    assert_eq!(schedule(&app, &alice, cal).await, jobs[0]);
    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("dav-worker.log"),
    );
    worker.ready("Worker ready").await;
    for (service, job) in [cal, card].into_iter().zip(jobs) {
        wait(&app, &alice, service, job).await;
    }

    let db = app.db(Some(&alice)).await;
    let encrypted: Vec<Vec<u8>> = sqlx::query_scalar("SELECT secret FROM accounts")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(encrypted.len(), 2);
    assert!(
        encrypted
            .iter()
            .all(|secret| [PASSWORD, USERNAME].iter().all(|value| {
                !secret
                    .windows(value.len())
                    .any(|bytes| bytes == value.as_bytes())
            }))
    );
    let server = app.db(None).await;
    let args: Vec<String> =
        sqlx::query_scalar("SELECT json(args) FROM river_job WHERE kind='sync_dav'")
            .fetch_all(&server)
            .await
            .unwrap();
    assert_eq!(args.len(), 2);
    for arg in args {
        let json: Value = serde_json::from_str(&arg).unwrap();
        assert_eq!(
            names(&json),
            ["service_id", "user_id"].into_iter().collect()
        );
    }
    let calendars = app.get("/api/calendars", Some(&alice), 200).await;
    assert_eq!(
        elements(&calendars)
            .iter()
            .map(|item| string(&item["name"]))
            .collect::<std::collections::BTreeSet<_>>(),
        ["Work & home", "Other"].into_iter().collect()
    );
    assert_eq!(
        elements(&calendars)
            .iter()
            .find(|item| item["name"] == "Work & home")
            .unwrap()["writable"],
        true
    );
    let work = elements(&calendars)
        .iter()
        .find(|row| row["name"] == "Work & home")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let token = || {
        sqlx::query_scalar::<_, String>("SELECT sync_token FROM collections WHERE id=?")
            .bind(work)
            .fetch_one(&db)
    };
    assert_eq!(token().await.unwrap(), "snapshot-1");
    let events = app.get("/api/events", Some(&alice), 200).await;
    assert_eq!(
        app.get(&format!("/api/calendars/{work}/events"), Some(&alice), 200)
            .await,
        events
    );
    app.get(&format!("/api/calendars/{work}/events"), Some(&bob), 404)
        .await;
    assert_eq!(elements(&events).len(), 2);
    assert!(events[0].get("raw").is_none());
    let original = app
        .get("/api/events?query=original", Some(&alice), 200)
        .await;
    let event_id = original[0]["id"].as_i64().unwrap();
    let event_path = format!("/api/events/{event_id}");
    let event = app.get(&event_path, Some(&alice), 200).await;
    assert_eq!(event["raw"], ORIGINAL);
    assert_eq!(event["etag"], "\"rev1\"");
    assert_eq!(event["summary"]["fields"]["start"]["value"], "20261207");
    assert_eq!(app.get("/api/events", Some(&bob), 200).await, json!([]));
    app.get(&event_path, Some(&bob), 404).await;
    app.get(&format!("/api/contacts/{event_id}"), Some(&alice), 404)
        .await;
    assert_eq!(
        app.get("/api/address-books", Some(&alice), 200).await[0]["name"],
        "People"
    );
    let contacts = app
        .get("/api/contacts?query=%C3%85SE&limit=1", Some(&alice), 200)
        .await;
    assert_eq!(elements(&contacts).len(), 1);
    assert_eq!(contacts[0]["summary"]["title"], "Åse Example");
    let contact_id = contacts[0]["id"].as_i64().unwrap();
    let contact_path = format!("/api/contacts/{contact_id}");
    assert_eq!(app.get(&contact_path, Some(&alice), 200).await["raw"], CARD);
    assert_eq!(
        app.get(
            &format!("/api/contacts?afterId={contact_id}"),
            Some(&alice),
            200
        )
        .await,
        json!([])
    );

    wait(&app, &alice, cal, schedule(&app, &alice, cal).await).await;
    assert_eq!(state.count("GET", MAIN_EVENT), 1);
    assert_eq!(state.count("GET", EXTRA_EVENT), 1);
    for failure in [
        Mode::IncompleteDiscovery,
        Mode::PartialReport,
        Mode::MissingObject,
    ] {
        state.set(failure);
        let job = schedule(&app, &alice, cal).await;
        error(&app, &alice, cal).await;
        assert_eq!(
            ids(&app.get("/api/calendars", Some(&alice), 200).await),
            ids(&calendars)
        );
        assert_eq!(app.get("/api/events", Some(&alice), 200).await, events);
        assert_eq!(
            app.get(&event_path, Some(&alice), 200).await["raw"],
            ORIGINAL
        );
        assert_eq!(token().await.unwrap(), "snapshot-1");
        state.set(Mode::Original);
        wait(&app, &alice, cal, job).await;
    }
    state.set(Mode::Updated);
    wait(&app, &alice, cal, schedule(&app, &alice, cal).await).await;
    assert_eq!(
        app.get("/api/events", Some(&alice), 200).await[0]["id"],
        event_id
    );
    assert_eq!(
        app.get(&event_path, Some(&alice), 200).await["raw"],
        ORIGINAL.replace("Original", "Updated")
    );
    assert_eq!(token().await.unwrap(), "snapshot-2");
    state.set(Mode::Empty);
    wait(&app, &alice, cal, schedule(&app, &alice, cal).await).await;
    assert_eq!(app.get("/api/events", Some(&alice), 200).await, json!([]));
    let remaining = app.get("/api/calendars", Some(&alice), 200).await;
    assert_eq!(elements(&remaining).len(), 1);
    assert_eq!(remaining[0]["name"], "Work & home");
    let unsafe_service = connect(&app, &alice, &peer, "caldav", "/unsafe/", 201).await["id"]
        .as_i64()
        .unwrap();
    schedule(&app, &alice, unsafe_service).await;
    assert!(
        error(&app, &alice, unsafe_service)
            .await
            .contains("configured origin")
    );
    assert_eq!(trap_calls.load(Ordering::SeqCst), 0);
    for service in [unsafe_service, card] {
        response(
            app.mutation(
                Method::DELETE,
                &format!("{SERVICES}/{service}"),
                Some(&alice),
            ),
            200,
        )
        .await;
    }
    assert_eq!(app.get("/api/contacts", Some(&alice), 200).await, json!([]));
    app.get(&contact_path, Some(&alice), 404).await;
    #[cfg(unix)]
    worker.terminate().await;
}

async fn seed_books(db: &SqlitePool) {
    sqlx::raw_sql(
        "INSERT INTO accounts(id,type,label,url,secret,sync_interval_seconds)
         VALUES(1,'carddav','carddav','https://cached.invalid/1/',x'00',300),
               (2,'caldav','caldav','https://cached.invalid/2/',x'00',300);
         INSERT INTO collections(id,account_id,kind,url,name,writable,generation)
         VALUES (1,1,'address_book','https://cached.invalid/1/','Collection 1',0,0),
                (2,1,'address_book','https://cached.invalid/2/','Collection 2',0,0),
                (3,2,'calendar','https://cached.invalid/3/','Collection 3',0,0);",
    )
    .execute(db)
    .await
    .unwrap();
}

async fn contact(db: &SqlitePool, id: i64, book: i64, name: &str) {
    let raw = format!(
        "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:{id}\r\nFN:{name}\r\nNOTE:Fixture note\r\nEND:VCARD\r\n"
    );
    let summary = json!({"title":name,"uid":id.to_string(),"fields":{"kind":"contact","emails":[],"phones":[],"organization":null},
        "contact_list":{"hasPhoto":false,"photoVersion":null,"notePreview":"Fixture note"}});
    sqlx::query("INSERT INTO items(id,collection_id,url,raw,summary,search_text,generation) VALUES(?,?,?,?,?,?,0)")
        .bind(id).bind(book).bind(format!("https://cached.invalid/{book}/{id}.vcf"))
        .bind(raw).bind(summary.to_string()).bind(name.to_lowercase()).execute(db).await.unwrap();
}

fn ids(page: &Value) -> Vec<i64> {
    elements(page)
        .iter()
        .map(|row| row["id"].as_i64().unwrap())
        .collect()
}

async fn page(
    app: &App,
    user: &User,
    query: &str,
    expected: &[i64],
    next_id: Option<i64>,
) -> Value {
    let request = app
        .request(Method::GET, &format!("/api/contacts{query}"))
        .header(header::COOKIE, &user.cookie);
    let reply = response(request, 200).await;
    let ids_header: Vec<_> = reply
        .headers()
        .get_all("X-Next-After-Id")
        .iter()
        .map(|header| header.to_str().unwrap().parse::<i64>().unwrap())
        .collect();
    assert_eq!(
        ids_header,
        next_id.into_iter().collect::<Vec<_>>(),
        "{query}"
    );
    let body: Value = reply.json().await.unwrap();
    assert!(body.is_array());
    assert_eq!(ids(&body), expected, "{query}");
    body
}

#[tokio::test]
async fn dav_cached_contact_pagination() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    for user in [&alice, &bob] {
        page(&app, user, "", &[], None).await;
    }
    let a = app.db(Some(&alice)).await;
    let b = app.db(Some(&bob)).await;
    seed_books(&a).await;
    seed_books(&b).await;
    for (id, book, name) in [
        (2, 1, "Team First"),
        (4, 1, "Individual"),
        (7, 2, "Team Other"),
        (12, 1, "Team Second"),
        (15, 1, "Team Third"),
        (18, 1, "Team Fourth"),
        (22, 1, "Different"),
        (25, 2, "Team Outside"),
    ] {
        contact(&a, id, book, name).await;
    }
    contact(&b, 15, 1, "Team Bob").await;
    sqlx::query("INSERT INTO items(id,collection_id,url,raw,summary,search_text,generation)
        VALUES(30,3,'https://cached.invalid/3/event.ics','',?,'team event',0)")
        .bind(json!({"title":"Team Event","uid":"event","fields":{"kind":"calendar","component":"VEVENT","recurring":false}}).to_string())
        .execute(&a).await.unwrap();
    let base = "?query=TEAM&collectionId=1";
    let first = page(&app, &alice, &format!("{base}&limit=2"), &[2, 12], Some(12)).await;
    assert!(
        elements(&first)
            .iter()
            .all(|row| row["notePreview"] == "Fixture note")
    );
    for (filter, expected, next) in [
        ("&limit=2&afterId=12", &[15, 18][..], None),
        ("&limit=3&afterId=12", &[15, 18], None),
        ("&limit=2&afterId=18", &[], None),
        ("&limit=1&offset=2", &[15], Some(15)),
        ("&limit=1&afterId=15", &[18], None),
    ] {
        page(&app, &alice, &format!("{base}{filter}"), expected, next).await;
    }
    for (query, expected, next) in [
        ("?limit=1", &[2][..], Some(2)),
        ("?query=team&collectionId=2&limit=2", &[7, 25], None),
        ("?query=team&collectionId=3&limit=1", &[], None),
        ("?query=missing&limit=1", &[], None),
    ] {
        page(&app, &alice, query, expected, next).await;
    }
    let bob_page = page(&app, &bob, &format!("{base}&limit=1"), &[15], None).await;
    assert_eq!(bob_page[0]["summary"]["title"], "Team Bob");
    page(&app, &bob, &format!("{base}&limit=1&afterId=15"), &[], None).await;
    for query in ["?limit=0", "?limit=501", "?afterId=-1", "?collectionId=0"] {
        let path = format!("/api/contacts{query}");
        let reply = response(
            app.request(Method::GET, &path)
                .header(header::COOKIE, &alice.cookie),
            400,
        )
        .await;
        assert!(!reply.headers().contains_key("X-Next-After-Id"));
    }
    let calendar = response(
        app.request(Method::GET, "/api/events?query=team&limit=1")
            .header(header::COOKIE, &alice.cookie),
        200,
    )
    .await;
    assert!(!calendar.headers().contains_key("X-Next-After-Id"));
    assert_eq!(ids(&calendar.json().await.unwrap()), [30]);
    for id in 1000..=1500 {
        contact(&a, id, 2, &format!("Bulk {id}")).await;
    }
    let bulk = "?query=bulk&collectionId=2&limit=500";
    page(
        &app,
        &alice,
        bulk,
        &(1000..1500).collect::<Vec<_>>(),
        Some(1499),
    )
    .await;
    page(&app, &alice, &format!("{bulk}&afterId=1499"), &[1500], None).await;
    let contract = app.get("/openapi.json", None, 200).await;
    let contacts = &contract["paths"]["/api/contacts"]["get"]["responses"]["200"];
    assert_eq!(
        contacts["content"]["application/json"]["schema"]["type"],
        "array"
    );
    let header = &contacts["headers"]["X-Next-After-Id"];
    assert_eq!(header["schema"]["type"], "integer");
    assert_eq!(header["schema"]["format"], "int64");
    assert_ne!(header["required"], true);
    assert!(string(&header["description"]).contains("only when"));
    assert!(string(&header["description"]).contains("afterId"));
    assert!(
        contract["paths"]["/api/events"]["get"]["responses"]["200"]["headers"]
            .get("X-Next-After-Id")
            .is_none()
    );
}

#[tokio::test]
async fn mcp_oauth_dav_scope_filters_discovery_and_calls() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    let client = oauth_client(&app).await;
    let contacts = oauth_access(&app, &alice, &client, &["contacts.read"]).await;
    let calendar = oauth_access(&app, &bob, &client, &["calendar.read"]).await;
    for (token, allowed, denied, scope) in [
        (
            &contacts,
            "contacts_address_books",
            "calendar_list",
            "calendar.read",
        ),
        (
            &calendar,
            "calendar_list",
            "contacts_address_books",
            "contacts.read",
        ),
    ] {
        let listed = rpc(&app, token, "tools/list", Value::Null).await;
        let tools = elements(&listed["result"]["tools"]);
        assert!(tools.iter().any(|entry| entry["name"] == allowed));
        assert!(!tools.iter().any(|entry| entry["name"] == denied));
        assert_ne!(tool(&app, token, allowed, json!({})).await["isError"], true);
        let rejected = tool(&app, token, denied, json!({})).await;
        assert_eq!(rejected["isError"], true);
        assert!(string(&rejected["content"][0]["text"]).contains(&format!("needs {scope}")));
    }
}
