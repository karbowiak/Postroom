use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::{sync::Notify, time::timeout};

use crate::{
    dav::{
        BOOK, CALENDAR, CARD, ORIGINAL, PASSWORD, SERVICES, USERNAME, etag, report, row, schedule,
        wait,
    },
    dav_remote::{basic, changed},
    dav_writable::{PRIVATE, Writable, handle},
    dav_writes::id,
    openapi::elements,
    provider::{HOST, HttpRequest, Peer},
    support::{App, Process, User, response},
};

const PREFS: &str = "/api/configuration/calendar";
const CALENDARS: &str = "/api/calendars";
const BOOKS: &str = "/api/address-books";
const ROTATED: &str = "synthetic-rotated-dav-password";
const NEW_USER: &str = "replacement@example.test";
const NEW_PASSWORD: &str = "synthetic-replacement-dav-password";
const EVENT: &str = "/homes/calendar/work/event.ics";
const PERSON: &str = "/homes/contacts/personal/person.vcf";

#[derive(Clone, Default)]
struct Pause {
    entered: Arc<Notify>,
    resume: Arc<Notify>,
}

impl Pause {
    async fn wait(&self) {
        timeout(Duration::from_secs(8), self.entered.notified())
            .await
            .unwrap();
    }
    async fn hold(&self) {
        self.entered.notify_one();
        timeout(Duration::from_secs(8), self.resume.notified())
            .await
            .unwrap();
    }
    fn release(&self) {
        self.resume.notify_one();
    }
}

#[derive(Default)]
struct SettingsState {
    discovery: Option<Pause>,
    inventory: BTreeMap<String, Pause>,
    failed_home: Option<&'static str>,
    bad_redirect: bool,
    include_readonly: bool,
    calls: BTreeMap<(String, String, &'static str), usize>,
}

struct SettingsPeer {
    peer: Peer,
    state: Arc<Mutex<SettingsState>>,
    trap_calls: Arc<std::sync::atomic::AtomicUsize>,
    _trap: Peer,
}

impl SettingsPeer {
    async fn start() -> Self {
        use std::sync::atomic::Ordering;
        let trap_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let trap = Peer::http({
            let calls = trap_calls.clone();
            move |_| {
                calls.fetch_add(1, Ordering::Relaxed);
                async { StatusCode::BAD_REQUEST.into_response() }
            }
        })
        .await;
        let state = Arc::new(Mutex::new(SettingsState::default()));
        let writable = Arc::new(Mutex::new(Writable::default()));
        let trap_url = format!("{}/trap", trap.origin());
        let peer = Peer::http({
            let state = state.clone();
            move |request| {
                settings_provider(request, state.clone(), writable.clone(), trap_url.clone())
            }
        })
        .await;
        Self {
            peer,
            state,
            trap_calls,
            _trap: trap,
        }
    }
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.peer.origin())
    }
    fn calls(&self, method: &str, path: &str, identity: &'static str) -> usize {
        self.state
            .lock()
            .unwrap()
            .calls
            .get(&(method.into(), path.into(), identity))
            .copied()
            .unwrap_or_default()
    }
    fn untouched_trap(&self) {
        assert_eq!(
            self.trap_calls.load(std::sync::atomic::Ordering::Relaxed),
            0
        );
    }
}

async fn settings_provider(
    mut request: HttpRequest,
    state: Arc<Mutex<SettingsState>>,
    writable: Arc<Mutex<Writable>>,
    trap: String,
) -> Response {
    let identity = match request
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        Some(value) if value == basic(USERNAME, PASSWORD) => "original",
        Some(value) if value == basic(USERNAME, ROTATED) => "rotated",
        Some(value) if value == basic(NEW_USER, NEW_PASSWORD) => "replacement",
        _ => return (StatusCode::UNAUTHORIZED, PRIVATE).into_response(),
    };
    let path = request.uri.path().to_owned();
    let method = request.method.as_str();
    let (discovery, inventory, failed, bad_redirect, include_readonly) = {
        let mut data = state.lock().unwrap();
        *data
            .calls
            .entry((method.into(), path.clone(), identity))
            .or_default() += 1;
        let discovery = if method == "PROPFIND"
            && matches!(path.as_str(), "/relocated/" | "/moved/remote.php/dav/")
        {
            data.discovery.take()
        } else {
            None
        };
        (
            discovery,
            data.inventory.get(&path).cloned(),
            data.failed_home == Some(path.as_str()),
            data.bad_redirect,
            data.include_readonly,
        )
    };
    if method == "PROPFIND" {
        if failed {
            return (StatusCode::SERVICE_UNAVAILABLE, PRIVATE).into_response();
        }
        match path.as_str() {
            "/relocated/" | "/moved/remote.php/dav/" => {
                if let Some(hold) = discovery {
                    hold.hold().await;
                }
                if path.starts_with("/moved/") {
                    return (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(header::LOCATION, "/dav/")],
                    )
                        .into_response();
                }
                return report([row(
                    &path,
                    "<c:calendar-home-set><d:href>/homes/calendar/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/homes/contacts/</d:href></a:addressbook-home-set>",
                )]);
            }
            "/redirect/" => return (StatusCode::FOUND, [(header::LOCATION, trap)]).into_response(),
            "/cloud/remote.php/dav/" => {
                return (
                    StatusCode::TEMPORARY_REDIRECT,
                    [(
                        header::LOCATION,
                        if bad_redirect { trap } else { "/dav/".into() },
                    )],
                )
                    .into_response();
            }
            "/homes/calendar/" if !include_readonly => {
                return report([
                    crate::dav::collection(&path, "", "", false),
                    crate::dav::collection(CALENDAR, "<c:calendar/>", "Work", true),
                ]);
            }
            "/rejected/" => return (StatusCode::FORBIDDEN, PRIVATE).into_response(),
            _ => {}
        }
    }
    if method == "REPORT" && matches!(path.as_str(), CALENDAR | BOOK) {
        let version = if let Some(hold) = inventory.filter(|_| identity == "rotated") {
            hold.hold().await;
            "stale-revision"
        } else {
            "same-revision"
        };
        let synthetic = etag(if path == CALENDAR { EVENT } else { PERSON }, version);
        let fixture_rows = {
            let fixture = writable.lock().unwrap();
            fixture
                .objects
                .iter()
                .filter(|(href, _)| href.starts_with(&path))
                .map(|(href, (tag, _))| {
                    row(
                        href,
                        &format!("<d:getetag>{}</d:getetag>", crate::dav_remote::escape(tag)),
                    )
                })
                .collect::<Vec<_>>()
        };
        return report(std::iter::once(synthetic).chain(fixture_rows));
    }
    if method == "GET" && matches!(path.as_str(), EVENT | PERSON) {
        let content = if path == PERSON {
            CARD.to_owned()
        } else if identity == "replacement" {
            ORIGINAL.replace("Original", "Updated")
        } else {
            ORIGINAL.into()
        };
        return (
            [(header::ETAG, request.headers[header::IF_MATCH].clone())],
            content,
        )
            .into_response();
    }
    request.headers.insert(
        header::AUTHORIZATION,
        basic(USERNAME, PASSWORD).parse().unwrap(),
    );
    handle(writable, request).await.unwrap()
}

fn worker(app: &App) -> Process {
    Process::spawn(
        app.command(["queue:work"]),
        app.path().join("settings-worker.log"),
    )
}

async fn latest(app: &App, user: &User, service: i64) -> i64 {
    app.get(
        &format!("/api/accounts/{service}/dav-sync-runs"),
        Some(user),
        200,
    )
    .await[0]["job_id"]
        .as_i64()
        .unwrap()
}

async fn credentials(db: &SqlitePool, service: i64) -> (Vec<u8>, i64, i64) {
    sqlx::query_as("SELECT secret, next_sync_at, generation FROM accounts WHERE id=?")
        .bind(service)
        .fetch_one(db)
        .await
        .unwrap()
}

async fn account_view(app: &App, user: &User, id: i64) -> Value {
    elements(&app.get(SERVICES, Some(user), 200).await)
        .iter()
        .find(|row| row["id"] == id)
        .unwrap()
        .clone()
}

async fn queue_reject(db: &SqlitePool, service: Option<i64>) {
    sqlx::query("CREATE TABLE fixture_rejected_service(id INTEGER)")
        .execute(db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO fixture_rejected_service VALUES (?)")
        .bind(service)
        .execute(db)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER reject_dav_job BEFORE INSERT ON river_job WHEN NEW.kind='sync_dav'
        AND EXISTS(SELECT 1 FROM fixture_rejected_service WHERE id IS NULL OR id=json_extract(NEW.args,'$.service_id'))
        BEGIN SELECT RAISE(ABORT,'fixture queue failure'); END").execute(db).await.unwrap();
}

async fn remove_rejection(db: &SqlitePool) {
    sqlx::query("DROP TRIGGER reject_dav_job")
        .execute(db)
        .await
        .unwrap();
    sqlx::query("DROP TABLE fixture_rejected_service")
        .execute(db)
        .await
        .unwrap();
}

#[tokio::test]
async fn dav_service_edits_preserve_credentials_and_fence_in_flight_sync() {
    let fixture = SettingsPeer::start().await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let login = json!({"type":"caldav","label":"Original","url":fixture.url("/dav/"),"username":USERNAME,"password":PASSWORD});
    let created = app
        .write(Method::POST, SERVICES, Some(&owner), login.clone(), 200)
        .await;
    let cal = id(&created);
    let path = format!("{SERVICES}/{cal}");
    let edit =
        json!({"type":"caldav","label":"Renamed","url":fixture.url("/dav/"),"username":USERNAME});
    for (user, status) in [(None, 401), (Some(&other), 404)] {
        app.write(Method::PUT, &path, user, edit.clone(), status)
            .await;
    }
    response(
        app.request(Method::PUT, &path)
            .header("Cookie", &owner.cookie)
            .header("Origin", fixture.peer.origin())
            .json(&edit),
        403,
    )
    .await;
    let mut initial = worker(&app);
    let initial_job = latest(&app, &owner, cal).await;
    wait(&app, &owner, cal, initial_job).await;
    initial.terminate().await;
    let calendar = id(&app.get(CALENDARS, Some(&owner), 200).await[0]);
    let events = app.get("/api/events", Some(&owner), 200).await;
    let prefs = app
        .write(
            Method::PATCH,
            PREFS,
            Some(&owner),
            json!({"defaultCalendar":calendar,"syncIntervalMinutes":0}),
            200,
        )
        .await;
    let db = app.db(Some(&owner)).await;
    let before = credentials(&db, cal).await;
    for (patch, status) in [
        (json!({"username":NEW_USER}), 400),
        (json!({"type":"carddav"}), 400),
        (json!({"syncIntervalSeconds":45}), 400),
        (json!({"url":fixture.url("/relocated/")}), 400),
        (json!({"password":"synthetic-wrong-password"}), 502),
        (
            json!({"url":fixture.url("/redirect/"),"password":PASSWORD}),
            502,
        ),
        (
            json!({"url":"http://127.0.0.2/dav/","password":PASSWORD}),
            400,
        ),
    ] {
        app.write(
            Method::PUT,
            &path,
            Some(&owner),
            changed(&edit, patch),
            status,
        )
        .await;
    }
    fixture.untouched_trap();
    assert_eq!(credentials(&db, cal).await, before);
    let queue = app.db(None).await;
    queue_reject(&queue, None).await;
    let renamed = app
        .write(Method::PUT, &path, Some(&owner), edit.clone(), 200)
        .await;
    remove_rejection(&queue).await;
    assert_eq!(renamed["id"], cal);
    assert_eq!(renamed["label"], "Renamed");
    assert_eq!(credentials(&db, cal).await.0, before.0);
    assert_eq!(credentials(&db, cal).await.1, -1);
    assert_eq!(app.get(PREFS, Some(&owner), 200).await, prefs);
    assert_eq!(app.get("/api/events", Some(&owner), 200).await, events);
    let held = Pause::default();
    fixture.state.lock().unwrap().discovery = Some(held.clone());
    let rotate = async {
        held.wait().await;
        app.write(
            Method::PUT,
            &path,
            Some(&owner),
            changed(&edit, json!({"password":ROTATED})),
            200,
        )
        .await;
        held.release();
    };
    tokio::join!(
        app.write(
            Method::PUT,
            &path,
            Some(&owner),
            changed(
                &edit,
                json!({"url":fixture.url("/relocated/"),"password":PASSWORD})
            ),
            409
        ),
        rotate
    );
    assert_ne!(credentials(&db, cal).await.0, before.0);
    let _worker = worker(&app);
    wait(&app, &owner, cal, latest(&app, &owner, cal).await).await;
    assert_eq!(fixture.calls("REPORT", CALENDAR, "rotated"), 1);
    let inventory = Pause::default();
    fixture
        .state
        .lock()
        .unwrap()
        .inventory
        .insert(CALENDAR.into(), inventory.clone());
    let stale = schedule(&app, &owner, cal).await;
    inventory.wait().await;
    let replaced = app
        .write(
            Method::PUT,
            &path,
            Some(&owner),
            changed(
                &edit,
                json!({"username":NEW_USER,"password":NEW_PASSWORD,"syncIntervalSeconds":120}),
            ),
            200,
        )
        .await;
    assert_eq!(replaced["id"], cal);
    assert_eq!(replaced["syncIntervalSeconds"], 120);
    let fresh_job = latest(&app, &owner, cal).await;
    assert_ne!(fresh_job, stale);
    wait(&app, &owner, cal, fresh_job).await;
    inventory.release();
    wait(&app, &owner, cal, stale).await;
    app.get(
        &format!("/api/events/{}", id(&events[0])),
        Some(&owner),
        404,
    )
    .await;
    let fresh = app.get("/api/events", Some(&owner), 200).await;
    assert_eq!(
        app.get(&format!("/api/events/{}", id(&fresh[0])), Some(&owner), 200)
            .await["raw"],
        ORIGINAL.replace("Original", "Updated")
    );
    assert_ne!(
        id(&app.get(CALENDARS, Some(&owner), 200).await[0]),
        calendar
    );
    assert!(app.get(PREFS, Some(&owner), 200).await["defaultCalendar"].is_null());
    let bob = app
        .write(Method::POST, SERVICES, Some(&other), login, 200)
        .await;
    assert_eq!(id(&bob), cal);
    assert_eq!(account_view(&app, &owner, cal).await["username"], NEW_USER);
}

#[tokio::test]
async fn dav_nextcloud_edits_are_atomic_across_linked_services_and_refreshes() {
    let fixture = SettingsPeer::start().await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let create = json!({"type":"nextcloud","label":"Cloud","url":fixture.url("/cloud/"),"username":USERNAME,"password":PASSWORD});
    let account = app
        .write(Method::POST, SERVICES, Some(&owner), create.clone(), 200)
        .await;
    let parent = id(&account);
    let path = format!("{SERVICES}/{parent}");
    let children = elements(&account["children"]);
    let [cal, card] = [id(&children[0]), id(&children[1])];
    assert_eq!(children[0]["type"], "caldav");
    assert_eq!(children[1]["type"], "carddav");
    let edit = json!({"type":"nextcloud","label":"Renamed cloud","url":fixture.url("/cloud/"),"username":USERNAME});
    for child in children {
        assert_eq!(child["parentId"], parent);
        app.write(
            Method::PUT,
            &format!("{SERVICES}/{}", id(child)),
            Some(&owner),
            edit.clone(),
            409,
        )
        .await;
    }
    let mut initial = worker(&app);
    for id in [cal, card] {
        wait(&app, &owner, id, latest(&app, &owner, id).await).await;
    }
    initial.terminate().await;
    let calendar = id(&app.get(CALENDARS, Some(&owner), 200).await[0]);
    let book = id(&app.get(BOOKS, Some(&owner), 200).await[0]);
    let prefs = app
        .write(
            Method::PATCH,
            PREFS,
            Some(&owner),
            json!({"defaultCalendar":calendar,"defaultAddressBook":book,"syncIntervalMinutes":0}),
            200,
        )
        .await;
    let db = app.db(Some(&owner)).await;
    let before = [credentials(&db, cal).await, credentials(&db, card).await];
    let moved = changed(
        &edit,
        json!({"url":fixture.url("/moved/"),"username":NEW_USER,"password":NEW_PASSWORD}),
    );
    for home in ["/homes/calendar/", "/homes/contacts/"] {
        fixture.state.lock().unwrap().failed_home = Some(home);
        app.write(Method::PUT, &path, Some(&owner), moved.clone(), 502)
            .await;
        assert_eq!(
            [credentials(&db, cal).await, credentials(&db, card).await],
            before
        );
        assert_eq!(app.get(PREFS, Some(&owner), 200).await, prefs);
    }
    fixture.state.lock().unwrap().failed_home = None;
    let queue = app.db(None).await;
    queue_reject(&queue, Some(cal)).await;
    let renamed = app
        .write(Method::PUT, &path, Some(&owner), edit.clone(), 200)
        .await;
    remove_rejection(&queue).await;
    assert_eq!(renamed["label"], "Renamed cloud");
    assert_eq!(credentials(&db, cal).await.1, -1);
    for (id, old) in [cal, card].into_iter().zip(&before) {
        assert_eq!(&credentials(&db, id).await.0, &old.0);
    }
    let held = Pause::default();
    fixture.state.lock().unwrap().discovery = Some(held.clone());
    let rotate = async {
        held.wait().await;
        app.write(
            Method::PUT,
            &path,
            Some(&owner),
            changed(&edit, json!({"password":ROTATED})),
            200,
        )
        .await;
        held.release();
    };
    tokio::join!(
        app.write(Method::PUT, &path, Some(&owner), moved.clone(), 409),
        rotate
    );
    let saved = [
        credentials(&db, cal).await.0,
        credentials(&db, card).await.0,
    ];
    assert_ne!(saved[0], saved[1]);
    for (cipher, old) in saved.iter().zip(&before) {
        assert_ne!(cipher, &old.0);
        assert!(
            !cipher
                .windows(ROTATED.len())
                .any(|p| p == ROTATED.as_bytes())
        );
    }
    let _worker = worker(&app);
    for id in [cal, card] {
        wait(&app, &owner, id, latest(&app, &owner, id).await).await;
    }
    let old_cal = Pause::default();
    let old_card = Pause::default();
    fixture.state.lock().unwrap().inventory = [
        (CALENDAR.into(), old_cal.clone()),
        (BOOK.into(), old_card.clone()),
    ]
    .into();
    let stale = [
        schedule(&app, &owner, cal).await,
        schedule(&app, &owner, card).await,
    ];
    tokio::join!(old_cal.wait(), old_card.wait());
    app.write(Method::PUT, &path, Some(&owner), moved, 200)
        .await;
    for (id, old) in [cal, card].into_iter().zip(stale) {
        let new = latest(&app, &owner, id).await;
        assert_ne!(old, new);
        wait(&app, &owner, id, new).await;
    }
    old_cal.release();
    old_card.release();
    for (id, old) in [cal, card].into_iter().zip(stale) {
        wait(&app, &owner, id, old).await;
    }
    assert_ne!(
        id(&app.get(CALENDARS, Some(&owner), 200).await[0]),
        calendar
    );
    assert_ne!(id(&app.get(BOOKS, Some(&owner), 200).await[0]), book);
    let fresh = app.get("/api/events", Some(&owner), 200).await;
    assert_eq!(
        app.get(&format!("/api/events/{}", id(&fresh[0])), Some(&owner), 200)
            .await["raw"],
        ORIGINAL.replace("Original", "Updated")
    );
    let prefs = app.get(PREFS, Some(&owner), 200).await;
    assert!(prefs["defaultCalendar"].is_null() && prefs["defaultAddressBook"].is_null());
    response(app.mutation(Method::DELETE, &path, Some(&other)), 404).await;
    response(app.mutation(Method::DELETE, &path, Some(&owner)), 200).await;
    for resource in [SERVICES, CALENDARS, BOOKS, "/api/events", "/api/contacts"] {
        assert_eq!(app.get(resource, Some(&owner), 200).await, json!([]));
    }
}

#[tokio::test]
async fn dav_groupware_defaults_inherit_schedules_and_scope_geocoding() {
    const PLACE: &str = "/api/places";
    let fixture = SettingsPeer::start().await;
    fixture.state.lock().unwrap().include_readonly = true;
    let calls = Arc::new(Mutex::new(BTreeMap::<String, usize>::new()));
    let geocoder = Peer::http({
        let calls = calls.clone();
        let trap = format!("{}/trap", fixture._trap.origin());
        move |request| {
            let calls = calls.clone();
            let trap = trap.clone();
            async move {
                assert_eq!(request.uri.path(), "/search");
                assert!(!request.headers.contains_key(header::AUTHORIZATION));
                assert!(!request.headers.contains_key(header::COOKIE));
                assert!(
                    request.headers[header::USER_AGENT]
                        .to_str()
                        .unwrap()
                        .starts_with("Postroom/")
                );
                let mut query: BTreeMap<_, _> =
                    reqwest::Url::parse(&format!("http://fixture{}", request.uri))
                        .unwrap()
                        .query_pairs()
                        .into_owned()
                        .collect();
                assert_eq!(query.remove("format").as_deref(), Some("jsonv2"));
                assert_eq!(query.remove("limit").as_deref(), Some("1"));
                let location = query.remove("q").unwrap();
                assert!(query.is_empty());
                *calls.lock().unwrap().entry(location.clone()).or_default() += 1;
                match location.as_str() {
                    "redirect street" => {
                        (StatusCode::FOUND, [(header::LOCATION, trap)]).into_response()
                    }
                    "unrecognized street" => axum::Json(json!([])).into_response(),
                    "invalid street" => axum::Json(
                        json!([{"lat":"NaN","lon":"12","boundingbox":["54","56","11","13"]}]),
                    )
                    .into_response(),
                    "main street 12, example town" => axum::Json(
                        json!([{"lat":"55.0","lon":"12.0","boundingbox":["54","56","11","13"]}]),
                    )
                    .into_response(),
                    _ => panic!("{location}"),
                }
            }
        }
    })
    .await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.env(
        "POSTROOM_NOMINATIM_URL",
        format!("{}/search", geocoder.origin()),
    );
    app.start("--http-only").await;
    let _worker = worker(&app);
    let (owner, other) = app.users().await;
    let locate = |user: &User, location: &str| {
        let url = reqwest::Url::parse_with_params(
            &format!("http://fixture{PLACE}"),
            [("location", location)],
        )
        .unwrap();
        app.request(Method::GET, &format!("{PLACE}?{}", url.query().unwrap()))
            .header("Cookie", &user.cookie)
    };
    for path in [PREFS, SERVICES, "/api/places?location=Example"] {
        app.get(path, None, 401).await;
    }
    let spec = app.get("/openapi.json", None, 200).await;
    let paths = &spec["paths"];
    assert_eq!(
        paths[PLACE]["get"]["parameters"][0]["schema"]["type"],
        "string"
    );
    assert!(
        paths[PREFS]["patch"]["requestBody"]["content"]["application/json"]["schema"].is_object()
    );
    assert_eq!(
        paths[format!("{SERVICES}/{{id}}")]["delete"]["parameters"][0]["schema"]["type"],
        "integer"
    );
    let defaults = json!({"defaultCalendar":null,"defaultAddressBook":null,"syncIntervalMinutes":5,"eventMaps":true,
        "timeZone":null,"defaultAlerts":[],"defaultAllDayAlerts":[]});
    assert_eq!(app.get(PREFS, Some(&owner), 200).await, defaults);
    for location in ["https://meet.example.test/call", "Room 4"] {
        assert_eq!(
            response(locate(&owner, location), 200)
                .await
                .json::<Value>()
                .await
                .unwrap(),
            json!({"status":"unsupported"})
        );
    }
    app.get(PLACE, Some(&owner), 400).await;
    assert!(calls.lock().unwrap().is_empty());
    let site = fixture.url("/cloud/");
    let login = json!({"type":"nextcloud","url":site,"username":USERNAME,"password":PASSWORD});
    let create = changed(&login, json!({"label":"Cloud fixture"}));
    app.write(
        Method::POST,
        SERVICES,
        Some(&owner),
        changed(&create, json!({"password":"wrong"})),
        502,
    )
    .await;
    fixture.state.lock().unwrap().bad_redirect = true;
    app.write(Method::POST, SERVICES, Some(&owner), create.clone(), 502)
        .await;
    fixture.untouched_trap();
    {
        let mut state = fixture.state.lock().unwrap();
        state.bad_redirect = false;
        state.failed_home = Some("/homes/contacts/");
    }
    app.write(Method::POST, SERVICES, Some(&owner), create.clone(), 502)
        .await;
    assert_eq!(app.get(SERVICES, Some(&owner), 200).await, json!([]));
    fixture.state.lock().unwrap().failed_home = None;
    let standalone = id(&app.write(Method::POST,SERVICES,Some(&owner),
        changed(&login,json!({"url":fixture.url(CALENDAR),"type":"caldav","label":"Explicit schedule","syncIntervalSeconds":900})),200).await);
    wait(
        &app,
        &owner,
        standalone,
        latest(&app, &owner, standalone).await,
    )
    .await;
    let account = app
        .write(Method::POST, SERVICES, Some(&owner), create, 200)
        .await;
    let services = elements(&account["children"]);
    let [cal, card] = [id(&services[0]), id(&services[1])];
    assert_eq!(services[0]["type"], "caldav");
    assert_eq!(services[1]["type"], "carddav");
    for child in services {
        assert_eq!(child["parentId"], account["id"]);
        assert!(child["syncIntervalSeconds"].is_null());
        assert_eq!(child["url"], format!("{site}remote.php/dav/"));
    }
    assert!(!account.to_string().contains(PASSWORD));
    let account_path = format!("{SERVICES}/{}", id(&account));
    let tested: Value = response(
        app.mutation(Method::POST, &format!("{account_path}/test"), Some(&owner)),
        200,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(tested["tested"], json!([cal, card]));
    assert_eq!(app.get(SERVICES, Some(&other), 200).await, json!([]));
    response(
        app.mutation(Method::DELETE, &account_path, Some(&other)),
        404,
    )
    .await;
    for id in [cal, card] {
        wait(&app, &owner, id, latest(&app, &owner, id).await).await;
    }
    let calendars = app.get(CALENDARS, Some(&owner), 200).await;
    let calendars = elements(&calendars);
    let local = id(calendars
        .iter()
        .find(|row| row["accountId"] == standalone)
        .unwrap());
    let calendar = id(calendars
        .iter()
        .find(|row| row["accountId"] == cal && row["writable"] == true)
        .unwrap());
    let readonly = id(calendars
        .iter()
        .find(|row| row["writable"] == false)
        .unwrap());
    let book = id(&app.get(BOOKS, Some(&owner), 200).await[0]);
    let settings = json!({"defaultCalendar":calendar,"defaultAddressBook":book,"syncIntervalMinutes":0,"eventMaps":false,
        "timeZone":"Europe/Copenhagen","defaultAlerts":[-600],"defaultAllDayAlerts":[-54000]});
    for invalid in [
        json!({"defaultCalendar":readonly}),
        json!({"defaultCalendar":book}),
        json!({"syncIntervalMinutes":2}),
        json!({"timeZone":"Mars/Olympus_Mons"}),
        json!({"defaultAlerts":[-400 * 86_400]}),
        json!({"defaultAllDayAlerts":vec![0; 17]}),
    ] {
        app.write(
            Method::PATCH,
            PREFS,
            Some(&owner),
            changed(&settings, invalid),
            400,
        )
        .await;
    }
    app.write(Method::PATCH, PREFS, Some(&other), settings.clone(), 400)
        .await;
    let saved = app
        .write(Method::PATCH, PREFS, Some(&owner), settings.clone(), 200)
        .await;
    assert_eq!(saved, settings);
    let partial = app
        .write(
            Method::PATCH,
            PREFS,
            Some(&owner),
            json!({"defaultCalendar":null}),
            200,
        )
        .await;
    assert_eq!(partial, changed(&settings, json!({"defaultCalendar":null})));
    let restored = app
        .write(
            Method::PATCH,
            PREFS,
            Some(&owner),
            json!({"defaultCalendar":calendar}),
            200,
        )
        .await;
    assert_eq!(restored, settings);
    for invalid in [json!({"eventMaps":null}), json!({"unknown":true})] {
        app.write(Method::PATCH, PREFS, Some(&owner), invalid, 400)
            .await;
    }
    assert_eq!(app.get(PREFS, Some(&other), 200).await, defaults);
    let db = app.db(Some(&owner)).await;
    let intervals = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT coalesce(sync_interval_seconds,next_sync_at-last_attempt_at)
            FROM accounts WHERE type IN ('caldav','carddav') ORDER BY id",
        )
        .fetch_all(&db)
    };
    assert_eq!(intervals().await.unwrap(), [900, 0, 0]);
    let location = "Main Street 12, Example Town";
    assert_eq!(
        response(locate(&owner, location), 200)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        json!({"status":"disabled"})
    );
    assert!(calls.lock().unwrap().is_empty());
    let event = json!({"summary":"Groupware default","allDay":true,"start":"2026-12-07","end":"2026-12-08"});
    let created = app
        .write(
            Method::POST,
            "/api/events",
            Some(&owner),
            event.clone(),
            201,
        )
        .await;
    assert_eq!(created["event"]["collection_id"], calendar);
    let created = app
        .write(
            Method::POST,
            &format!("/api/calendars/{local}/events"),
            Some(&owner),
            event.clone(),
            201,
        )
        .await;
    assert_eq!(created["event"]["collection_id"], local);
    let contact = app
        .write(
            Method::POST,
            "/api/contacts",
            Some(&owner),
            json!({"displayName":"Default destination"}),
            201,
        )
        .await;
    assert_eq!(contact["contact"]["collection_id"], book);
    sqlx::query("UPDATE accounts SET next_sync_at=0 WHERE parent_id IS NOT NULL")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DELETE FROM collections WHERE id=?")
        .bind(calendar)
        .execute(&db)
        .await
        .unwrap();
    for svc in [cal, card] {
        assert_eq!(
            elements(
                &app.get(
                    &format!("/api/accounts/{svc}/dav-sync-runs"),
                    Some(&owner),
                    200
                )
                .await
            )
            .len(),
            1
        );
    }
    assert!(app.get(PREFS, Some(&owner), 200).await["defaultCalendar"].is_null());
    wait(&app, &owner, cal, schedule(&app, &owner, cal).await).await;
    assert!(app.get(PREFS, Some(&owner), 200).await["defaultCalendar"].is_null());
    let restored = elements(&app.get(CALENDARS, Some(&owner), 200).await)
        .iter()
        .find(|row| row["accountId"] == cal && row["writable"] == true)
        .map(id)
        .unwrap();
    assert_ne!(restored, calendar);
    let settings = changed(
        &settings,
        json!({"defaultCalendar":restored,"eventMaps":true,"syncIntervalMinutes":15}),
    );
    app.write(Method::PATCH, PREFS, Some(&owner), settings.clone(), 200)
        .await;
    assert_eq!(intervals().await.unwrap(), [900, 900, 900]);
    let reply = response(locate(&owner, "Room 4, MAIN Street 12, Example Town"), 200).await;
    assert_eq!(reply.headers()["Cache-Control"], "no-store");
    let found =
        json!({"status":"found","place":{"lat":55.0,"lon":12.0,"bbox":[54.0,56.0,11.0,13.0]}});
    assert_eq!(reply.json::<Value>().await.unwrap(), found);
    for user in [&owner, &other] {
        assert_eq!(
            response(locate(user, location), 200)
                .await
                .json::<Value>()
                .await
                .unwrap(),
            found
        );
    }
    assert_eq!(calls.lock().unwrap()["main street 12, example town"], 2);
    for _ in 0..2 {
        for (location, status) in [
            ("Unrecognized Street", "missing"),
            ("Invalid Street", "unavailable"),
        ] {
            assert_eq!(
                response(locate(&owner, location), 200)
                    .await
                    .json::<Value>()
                    .await
                    .unwrap(),
                json!({"status":status})
            );
        }
    }
    assert_eq!(calls.lock().unwrap()["unrecognized street"], 1);
    assert_eq!(calls.lock().unwrap()["invalid street"], 2);
    assert_eq!(
        response(locate(&owner, "Redirect Street"), 200)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        json!({"status":"unavailable"})
    );
    fixture.untouched_trap();
    app.write(
        Method::PATCH,
        PREFS,
        Some(&owner),
        changed(&settings, json!({"eventMaps":false})),
        200,
    )
    .await;
    assert_eq!(
        response(locate(&owner, location), 200)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        json!({"status":"disabled"})
    );
    assert_eq!(calls.lock().unwrap()["main street 12, example town"], 2);
    response(
        app.mutation(Method::DELETE, &format!("{SERVICES}/{cal}"), Some(&owner)),
        409,
    )
    .await;
    response(
        app.mutation(Method::DELETE, &account_path, Some(&owner)),
        200,
    )
    .await;
    assert_eq!(
        elements(&app.get(SERVICES, Some(&owner), 200).await)
            .iter()
            .map(id)
            .collect::<Vec<_>>(),
        [standalone]
    );
    let prefs = app.get(PREFS, Some(&owner), 200).await;
    assert!(prefs["defaultCalendar"].is_null());
    assert!(prefs["defaultAddressBook"].is_null());
}
