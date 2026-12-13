use std::sync::{Arc, Mutex};

use reqwest::Method;
use serde_json::{Value, json};

use crate::{
    dav::{BOOK, CALENDAR, CARD, OTHER, connect, schedule, wait},
    dav_remote::changed,
    dav_writable::{Mode, Writable, writable},
    openapi::{elements, names, strings},
    provider::{HOST, Peer},
    support::{App, Process, User, eventually, response, string},
};

const EVENTS: &str = "/api/events";
const CONTACTS: &str = "/api/contacts";
const BOOKS: &str = "/api/address-books";
const CALENDARS: &str = "/api/calendars";
const RANGE: &str = "/api/events?start=2027-03-26T00:00:00Z&end=2027-04-04T00:00:00Z";

pub fn event(uid: &str, props: &[&str]) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nSUMMARY:{uid}\r\n{}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        props.join("\r\n")
    )
}

pub fn card(uid: &str, version: &str, props: &[&str]) -> String {
    format!(
        "BEGIN:VCARD\r\nVERSION:{version}\r\nUID:{uid}\r\nFN:{uid}\r\n{}\r\nEND:VCARD\r\n",
        props.join("\r\n")
    )
}

pub async fn add(app: &App, owner: &User, peer: &Peer, kind: &str, path: &str) -> i64 {
    let service = id(&connect(app, owner, peer, kind, path, 201).await);
    wait(app, owner, service, schedule(app, owner, service).await).await;
    service
}

pub fn id(value: &Value) -> i64 {
    value["id"].as_i64().unwrap()
}

pub async fn update(
    app: &App,
    owner: &User,
    path: &str,
    body: Value,
    tag: Option<&str>,
    status: u16,
) -> Value {
    let mut request = app.mutation(Method::PATCH, path, Some(owner)).json(&body);
    if let Some(tag) = tag {
        request = request.header("If-Match", tag);
    }
    response(request, status).await.json().await.unwrap()
}

async fn calendar_patch(app: &App, owner: &User, detail: &Value, body: Value) -> Value {
    update(
        app,
        owner,
        &format!("{EVENTS}/{}", id(detail)),
        body,
        detail["etag"].as_str(),
        200,
    )
    .await
}

async fn projected(app: &App, owner: &User, saved: Value, expected: Value) -> Value {
    assert!(saved.get("warning").is_none());
    let detail = &saved["event"];
    let occurrence = &saved["occurrence"];
    assert_eq!(
        app.get(&format!("/api/events/{}", id(detail)), Some(owner), 200)
            .await,
        *detail
    );
    assert!(string(&detail["raw"]).starts_with("BEGIN:VCALENDAR"));
    for (field, detail_value) in [
        ("objectId", &detail["id"]),
        ("calendarId", &detail["collection_id"]),
        ("calendar", &detail["collection_name"]),
        ("uid", &detail["summary"]["uid"]),
        ("etag", &detail["etag"]),
    ] {
        assert_eq!(occurrence[field], *detail_value);
    }
    assert!(occurrence["etag"].is_string());
    assert_eq!(occurrence["recurring"], false);
    for (field, value) in expected.as_object().unwrap() {
        assert_eq!(occurrence[field], *value, "{field}");
    }
    let listed = app
        .get(
            &format!("{RANGE}&collectionId={}", detail["collection_id"]),
            Some(owner),
            200,
        )
        .await;
    assert_eq!(
        elements(&listed["events"])
            .iter()
            .filter(|item| item["objectId"] == detail["id"])
            .collect::<Vec<_>>(),
        [occurrence]
    );
    assert_eq!(
        app.get(
            &format!("/api/events/{}", string(&occurrence["id"])),
            Some(owner),
            200
        )
        .await,
        *occurrence
    );
    detail.clone()
}

#[tokio::test]
async fn dav_calendar_save_occurrences_reflect_provider_confirmed_content() {
    let state = Arc::new(Mutex::new(Writable::default()));
    for (path, uid, props) in [
        (
            "floating",
            "Floating",
            vec!["DTSTART:20270329T093000", "DURATION:PT45M"],
        ),
        (
            "named",
            "Named",
            vec![
                "DTSTART;TZID=Europe/Copenhagen:20270329T090000",
                "DTEND;TZID=Europe/Copenhagen:20270329T100000",
            ],
        ),
        (
            "series",
            "Series",
            vec![
                "DTSTART:20270329T093000Z",
                "DTEND:20270329T103000Z",
                "RRULE:FREQ=DAILY;COUNT=1",
            ],
        ),
        (
            "cancelled",
            "Cancelled",
            vec![
                "DTSTART:20270329T093000Z",
                "DTEND:20270329T103000Z",
                "STATUS:CANCELLED",
            ],
        ),
        (
            "unknown",
            "Unknown",
            vec![
                "DTSTART;TZID=Fixture/Unknown:20270329T093000",
                "DTEND;TZID=Fixture/Unknown:20270329T103000",
            ],
        ),
    ] {
        state.lock().unwrap().insert(
            &format!("{CALENDAR}{path}.ics"),
            &format!("\"{path}-tag\""),
            &event(uid, &props),
        );
    }
    let peer = writable(&state, false).await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("calendar-save-worker.log"),
    );
    let owner = app.register("event-save").await;
    for path in [CALENDAR, OTHER] {
        add(&app, &owner, &peer, "caldav", path).await;
    }
    let calendars = app.get(CALENDARS, Some(&owner), 200).await;
    let calendar_id = |name| {
        id(elements(&calendars)
            .iter()
            .find(|row| row["name"] == name)
            .unwrap())
    };
    let calendar = calendar_id("Work & home");
    let destination = calendar_id("Other");
    // A read-only calendar is refused as the target of a new event.
    let db = app.db(Some(&owner)).await;
    let writable = |on: bool| {
        sqlx::query("UPDATE collections SET writable=? WHERE id=?")
            .bind(on)
            .bind(destination)
            .execute(&db)
    };
    writable(false).await.unwrap();
    app.write(
        Method::POST,
        EVENTS,
        Some(&owner),
        json!({"calendarId":destination,"summary":"Refused","allDay":false,
            "start":"2027-03-29T10:00:00Z","end":"2027-03-29T11:00:00Z"}),
        403,
    )
    .await;
    writable(true).await.unwrap();
    let originals = app.get("/api/events", Some(&owner), 200).await;
    let original = |title| {
        elements(&originals)
            .iter()
            .find(|row| row["summary"]["title"] == title)
            .unwrap()
    };
    {
        let mut fixture = state.lock().unwrap();
        fixture.mode = Mode::Normalized;
        fixture.rewrite = vec![
            ("DTSTART:20270329T100000Z", "DTSTART:20270329T103000Z"),
            ("DTEND:20270329T110000Z", "DTEND:20270329T120000Z"),
            ("SUMMARY:Submitted", "SUMMARY:Confirmed"),
        ];
    }
    let saved = app
        .write(
            Method::POST,
            EVENTS,
            Some(&owner),
            json!({
                "calendarId":calendar,"summary":"Submitted","allDay":false,
                "start":"2027-03-29T12:00:00+02:00","end":"2027-03-29T13:00:00+02:00",
                "location":"Synthetic venue","description":"First line\nSecond line"
            }),
            201,
        )
        .await;
    let timed = projected(&app,&owner,saved,json!({"allDay":false,"floating":false,"timezone":"UTC","calendarId":calendar,
        "start":"2027-03-29T10:30:00Z","end":"2027-03-29T12:00:00Z","summary":"Confirmed","location":"Synthetic venue","description":"First line\nSecond line"})).await;
    assert!(string(&timed["raw"]).contains("X-NORMALIZED:provider"));
    {
        let mut fixture = state.lock().unwrap();
        fixture.mode = Mode::Normal;
        fixture.rewrite.clear();
    }
    let times = json!({"start":"2027-03-30T16:30:00Z","end":"2027-03-30T17:15:00Z"});
    let updated = projected(
        &app,
        &owner,
        calendar_patch(&app, &owner, &timed, times.clone()).await,
        times.clone(),
    )
    .await;
    assert_ne!(timed["etag"], updated["etag"]);
    // Alerts: written as VALARMs, and read back on the occurrence as they were sent.
    let alerts = json!({"alerts":[{"offset":-600},{"offset":0,"fromEnd":true}]});
    let updated = projected(
        &app,
        &owner,
        calendar_patch(&app, &owner, &updated, alerts.clone()).await,
        alerts,
    )
    .await;
    let raw = string(&updated["raw"]);
    assert!(
        raw.contains("TRIGGER:-PT10M") && raw.contains("TRIGGER;RELATED=END:PT0S"),
        "{raw}"
    );
    let moved = projected(
        &app,
        &owner,
        calendar_patch(&app, &owner, &updated, json!({"calendarId":destination})).await,
        changed(&times, json!({"calendarId":destination})),
    )
    .await;
    assert_ne!(updated["id"], moved["id"]);
    app.get(&format!("/api/events/{}", id(&updated)), Some(&owner), 404)
        .await;
    let all_day = json!({"summary":"All day","calendarId":calendar,"allDay":true,"start":"2027-03-29","end":"2027-04-01"});
    let saved = app
        .write(Method::POST, EVENTS, Some(&owner), all_day.clone(), 201)
        .await;
    let all = projected(
        &app,
        &owner,
        saved,
        changed(&all_day, json!({"floating":false})),
    )
    .await;
    let dates = json!({"start":"2027-03-31","end":"2027-04-02"});
    let all = projected(
        &app,
        &owner,
        calendar_patch(&app, &owner, &all, dates.clone()).await,
        changed(&dates, json!({"allDay":true})),
    )
    .await;
    state.lock().unwrap().fail_delete =
        Some(format!("{CALENDAR}{}.ics", string(&all["summary"]["uid"])));
    let partial = calendar_patch(&app, &owner, &all, json!({"calendarId":destination})).await;
    assert_eq!(names(&partial), ["event", "warning"].into());
    assert!(string(&partial["warning"]).contains("original could not be removed"));
    assert_eq!(partial["event"]["collection_id"], destination);
    // The provider may have removed the original before failing, so its validator is dropped.
    assert_eq!(
        app.get(&format!("/api/events/{}", id(&all)), Some(&owner), 200)
            .await,
        changed(&all, json!({"etag":null}))
    );
    let floating=projected(&app,&owner,calendar_patch(&app,&owner,original("Floating"),json!({"description":"Floating duration"})).await,
        json!({"timezone":"floating","floating":true,"allDay":false,"start":"2027-03-29T09:30:00","end":"2027-03-29T10:15:00"})).await;
    projected(&app,&owner,calendar_patch(&app,&owner,original("Named"),json!({"summary":"Named zone"})).await,
        json!({"timezone":"Europe/Copenhagen","floating":false,"start":"2027-03-29T07:00:00Z","end":"2027-03-29T08:00:00Z"})).await;
    for title in ["Series", "Cancelled", "Unknown"] {
        let saved = calendar_patch(
            &app,
            &owner,
            original(title),
            json!({"description":"Saved without a range projection"}),
        )
        .await;
        assert_eq!(names(&saved), ["event"].into());
        assert_ne!(saved["event"]["etag"], original(title)["etag"]);
        assert_eq!(
            app.get(
                &format!("/api/events/{}", id(&saved["event"])),
                Some(&owner),
                200
            )
            .await,
            saved["event"]
        );
    }
    {
        let mut fixture = state.lock().unwrap();
        fixture.mode = Mode::Normalized;
        fixture.fail_get = Some(format!("{CALENDAR}floating.ics"));
    }
    let unverified = calendar_patch(
        &app,
        &owner,
        &floating,
        json!({"summary":"Provider fetch failed after PUT"}),
    )
    .await;
    assert_eq!(names(&unverified), ["event"].into());
    assert!(unverified["event"]["etag"].is_null());
    assert!(
        string(&unverified["event"]["raw"]).contains("SUMMARY:Provider fetch failed after PUT")
    );
    let spec = app.get("/openapi.json", None, 200).await;
    for (path, method, status) in [
        (EVENTS, "post", "201"),
        ("/api/events/{id}", "patch", "200"),
    ] {
        assert_eq!(
            spec["paths"][path][method]["responses"][status]["content"]["application/json"]["schema"]
                ["$ref"],
            "#/components/schemas/DavEventSaved"
        );
    }
    let schemas = &spec["components"]["schemas"];
    let saved = &schemas["DavEventSaved"];
    assert!(!strings(&saved["required"]).contains("occurrence"));
    assert!(names(&saved["properties"]).is_superset(&["event", "occurrence", "warning"].into()));
    let projection = &saved["properties"]["occurrence"];
    assert!(string(&projection["description"]).contains("Refresh the calendar range"));
    assert!(
        projection
            .to_string()
            .contains("#/components/schemas/DavCalendarOccurrence")
    );
    for (name, kind) in [
        ("start", "string"),
        ("end", "string"),
        ("calendarId", "integer"),
        ("allDay", "boolean"),
        ("floating", "boolean"),
    ] {
        assert_eq!(
            schemas["DavCalendarOccurrence"]["properties"][name]["type"],
            kind
        );
    }
}

fn photo(rgb: [u8; 3]) -> Vec<u8> {
    use image::{ExtendedColorType, ImageEncoder as _, codecs::png::PngEncoder};
    let mut image = Vec::new();
    PngEncoder::new(&mut image)
        .write_image(&rgb, 1, 1, ExtendedColorType::Rgb8)
        .unwrap();
    image
}

fn assert_no_photo(row: &Value, check_note: bool) {
    assert_eq!(row["hasPhoto"], false);
    assert!(row["photoVersion"].is_null());
    if check_note {
        assert!(row["notePreview"].is_null());
    }
}

fn schema_properties(spec: &Value, schema: &Value) -> serde_json::Map<String, Value> {
    if let Some(reference) = schema["$ref"].as_str() {
        return schema_properties(
            spec,
            &spec["components"]["schemas"][reference.rsplit('/').next().unwrap()],
        );
    }
    let mut properties = schema["properties"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(members) = schema["allOf"].as_array() {
        for member in members {
            properties.extend(schema_properties(spec, member));
        }
    }
    properties
}

#[tokio::test]
async fn dav_list_metadata_projects_contacts_photos_and_collection_defaults() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use sha2::{Digest as _, Sha256};

    let state = Arc::new(Mutex::new(Writable::default()));
    let peer = writable(&state, false).await;
    let original = photo([255, 0, 0]);
    let replacement = photo([0, 0, 255]);
    let encoded = STANDARD.encode(&original);
    let note = "é".repeat(300);
    let preview = format!("First, part; line\nfolded {note}")
        .chars()
        .take(240)
        .collect::<String>();
    for (path, tag, raw) in [
        (
            "embedded",
            "v1",
            card(
                "Embedded",
                "3.0",
                &[
                    "PHOTO:https://example.invalid/ignore",
                    &format!("PHOTO;ENCODING=b;TYPE=PNG:{encoded}"),
                    r"NOTE: First\, part\; line\nfol",
                    &format!(" ded {note}"),
                    "NOTE:Only the first note is previewed",
                ],
            ),
        ),
        (
            "remote",
            "remote",
            card(
                "Remote",
                "4.0",
                &[&format!("PHOTO;VALUE=uri:{}/must-not-fetch", peer.origin())],
            ),
        ),
        (
            "wrong",
            "wrong",
            card(
                "Wrong type",
                "4.0",
                &[&format!("PHOTO;VALUE=uri:data:image/jpeg;base64,{encoded}")],
            ),
        ),
        (
            "broken",
            "broken",
            card(
                "Broken data",
                "4.0",
                &[&format!("PHOTO;VALUE=uri:data:image/png;base64,{encoded}!")],
            ),
        ),
    ] {
        state
            .lock()
            .unwrap()
            .insert(&format!("{BOOK}{path}.vcf"), &format!("\"{tag}\""), &raw);
    }
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("metadata-worker.log"),
    );
    let (owner, other) = app.users().await;
    let cal = add(&app, &owner, &peer, "caldav", CALENDAR).await;
    let dav = add(&app, &owner, &peer, "carddav", BOOK).await;
    let book = id(&app.get(BOOKS, Some(&owner), 200).await[0]);
    let calendar = id(&app.get(CALENDARS, Some(&owner), 200).await[0]);
    let db = app.db(Some(&owner)).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM items WHERE json_type(summary,'$.contact_list')='object'"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        4
    );
    sqlx::query("INSERT INTO accounts(id,type,label,url) VALUES (41,'nextcloud','Shared workspace','https://private.invalid/')").execute(&db).await.unwrap();
    sqlx::query("UPDATE accounts SET parent_id=41 WHERE id IN (?,?)")
        .bind(cal)
        .bind(dav)
        .execute(&db)
        .await
        .unwrap();
    let second_service:i64=sqlx::query_scalar("INSERT INTO accounts(type,label,url,sync_interval_seconds)
        SELECT type,'Local service','https://standalone.invalid/',300 FROM accounts WHERE id=? RETURNING id").bind(dav).fetch_one(&db).await.unwrap();
    let second = crate::dav_remote::seed_collection(
        &db,
        second_service,
        "https://standalone.invalid/people/",
        false,
    )
    .await;
    sqlx::query("INSERT INTO items(collection_id,url,raw,summary,search_text,generation)
        SELECT ?, 'https://standalone.invalid/people/other.vcf',raw,json_set(summary,'$.title','Other book entry'),'other book entry',0
        FROM items WHERE etag='\"remote\"'").bind(second).execute(&db).await.unwrap();
    for path in [CONTACTS, BOOKS, CALENDARS] {
        app.get(path, None, 401).await;
    }
    assert_eq!(
        app.get(
            &format!("{CONTACTS}?collectionId={book}"),
            Some(&other),
            200
        )
        .await,
        json!([])
    );
    for path in [BOOKS, CALENDARS] {
        assert_eq!(app.get(path, Some(&other), 200).await, json!([]));
    }
    let entries = app
        .get(
            &format!("{CONTACTS}?collectionId={book}"),
            Some(&owner),
            200,
        )
        .await;
    let entries = elements(&entries);
    assert_eq!(entries.len(), 4);
    assert!(entries.iter().all(|row| row["collection_id"] == book));
    assert_eq!(
        elements(
            &app.get(
                &format!(
                    "{CONTACTS}?collectionId={book}&afterId={}&limit=2",
                    id(&entries[0])
                ),
                Some(&owner),
                200
            )
            .await
        ),
        &entries[1..3]
    );
    let other_path = format!("{CONTACTS}?collectionId={second}");
    assert_eq!(
        app.get(&other_path, Some(&owner), 200).await[0]["summary"]["title"],
        "Other book entry"
    );
    assert_eq!(
        app.get(
            &format!("{CONTACTS}?collectionId={calendar}"),
            Some(&owner),
            200
        )
        .await,
        json!([])
    );
    let embedded = entries
        .iter()
        .find(|row| row["summary"]["title"] == "Embedded")
        .unwrap();
    assert_eq!(embedded["hasPhoto"], true);
    assert_eq!(
        embedded["photoVersion"],
        data_encoding::HEXLOWER.encode(&Sha256::digest(&original))
    );
    assert_eq!(embedded["notePreview"], preview);
    assert_eq!(
        names(embedded),
        [
            "id",
            "collection_id",
            "collection_name",
            "summary",
            "etag",
            "hasPhoto",
            "photoVersion",
            "notePreview"
        ]
        .into()
    );
    assert!(embedded["summary"].get("contact_list").is_none());
    let contact = format!("{CONTACTS}/{}", id(embedded));
    let photo = format!("{contact}/photo");
    app.get(&photo, Some(&other), 404).await;
    let reply = response(
        app.request(Method::GET, &photo)
            .header("Cookie", &owner.cookie),
        200,
    )
    .await;
    assert_eq!(reply.headers()["Content-Type"], "image/png");
    assert_eq!(
        reply.headers()["ETag"],
        format!(
            "\"photo-{}-{}\"",
            id(embedded),
            string(&embedded["photoVersion"])
        )
    );
    assert_eq!(reply.bytes().await.unwrap().as_ref(), original);
    for entry in entries.iter().filter(|row| row["id"] != embedded["id"]) {
        assert_no_photo(entry, true);
        app.get(
            &format!("{CONTACTS}/{}/photo", id(entry)),
            Some(&owner),
            404,
        )
        .await;
    }
    assert_eq!(state.lock().unwrap().count("GET", "/must-not-fetch"), 0);
    let (cached, raw): (String, String) =
        sqlx::query_as("SELECT summary,raw FROM items WHERE id=?")
            .bind(id(embedded))
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(cached.contains(string(&embedded["photoVersion"])) && !cached.contains(&encoded));
    assert!(raw.contains(&encoded));
    let query = format!(
        "{CONTACTS}?collectionId={book}&afterId={}&limit=1",
        id(embedded) - 1
    );
    let renamed = update(
        &app,
        &owner,
        &contact,
        json!({"displayName":"Renamed"}),
        embedded["etag"].as_str(),
        200,
    )
    .await;
    assert_eq!(
        app.get(&query, Some(&owner), 200).await[0]["photoVersion"],
        embedded["photoVersion"]
    );
    let replaced = update(
        &app,
        &owner,
        &contact,
        json!({"photo":format!("data:image/png;base64,{}",STANDARD.encode(&replacement))}),
        renamed["contact"]["etag"].as_str(),
        200,
    )
    .await;
    let item = &app.get(&query, Some(&owner), 200).await[0];
    assert_eq!(
        item["photoVersion"],
        data_encoding::HEXLOWER.encode(&Sha256::digest(&replacement))
    );
    assert_eq!(item["hasPhoto"], true);
    assert_eq!(item["notePreview"], embedded["notePreview"]);
    assert_eq!(
        response(
            app.request(Method::GET, &photo)
                .header("Cookie", &owner.cookie),
            200
        )
        .await
        .bytes()
        .await
        .unwrap()
        .as_ref(),
        replacement
    );
    update(
        &app,
        &owner,
        &contact,
        json!({"photo":null}),
        replaced["contact"]["etag"].as_str(),
        200,
    )
    .await;
    let item = &app.get(&query, Some(&owner), 200).await[0];
    assert_no_photo(item, false);
    assert_eq!(item["notePreview"], embedded["notePreview"]);
    app.get(&photo, Some(&owner), 404).await;
    let books = app.get(BOOKS, Some(&owner), 200).await;
    let calendar_entry = app.get(CALENDARS, Some(&owner), 200).await;
    let get_book = |id| elements(&books).iter().find(|row| row["id"] == id).unwrap();
    for (entry, service, label) in [
        (get_book(book), dav, "carddav"),
        (&calendar_entry[0], cal, "caldav"),
    ] {
        assert_eq!(entry["accountId"], service);
        assert_eq!(entry["accountLabel"], label);
        assert_eq!(entry["nextcloudAccountId"], 41);
        assert_eq!(entry["nextcloudAccountLabel"], "Shared workspace");
        assert!(entry.get("url").is_none() && entry.get("credentials").is_none());
        assert_eq!(entry["isDefault"], false);
    }
    let extra = get_book(second);
    assert_eq!(extra["accountLabel"], "Local service");
    assert!(extra["nextcloudAccountId"].is_null() && extra["nextcloudAccountLabel"].is_null());
    let preferences = "/api/configuration/calendar";
    let defaults = json!({"defaultCalendar":calendar,"defaultAddressBook":book,"syncIntervalMinutes":5,"eventMaps":true});
    app.write(
        Method::PATCH,
        preferences,
        Some(&other),
        defaults.clone(),
        400,
    )
    .await;
    app.write(
        Method::PATCH,
        preferences,
        Some(&owner),
        changed(&defaults, json!({"defaultAddressBook":second})),
        400,
    )
    .await;
    app.write(
        Method::PATCH,
        preferences,
        Some(&owner),
        defaults.clone(),
        200,
    )
    .await;
    for (path, selected) in [(BOOKS, book), (CALENDARS, calendar)] {
        let records = app.get(path, Some(&owner), 200).await;
        assert_eq!(
            elements(&records)
                .iter()
                .filter(|row| row["isDefault"] == true)
                .map(id)
                .collect::<Vec<_>>(),
            [selected]
        );
    }
    app.write(
        Method::PATCH,
        preferences,
        Some(&owner),
        changed(
            &defaults,
            json!({"defaultCalendar":null,"defaultAddressBook":null}),
        ),
        200,
    )
    .await;
    for path in [BOOKS, CALENDARS] {
        assert!(
            elements(&app.get(path, Some(&owner), 200).await)
                .iter()
                .all(|row| row["isDefault"] == false)
        );
    }
    let spec = app.get("/openapi.json", None, 200).await;
    let items = |path| {
        schema_properties(
            &spec,
            &spec["paths"][path]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
                ["items"],
        )
    };
    let contact = items(CONTACTS);
    for name in ["id", "collection_id", "collection_name", "etag", "summary"] {
        assert!(contact.contains_key(name));
    }
    assert_eq!(contact["hasPhoto"]["type"], "boolean");
    assert_eq!(
        strings(&contact["photoVersion"]["type"]),
        ["string", "null"].into()
    );
    assert_eq!(
        strings(&contact["notePreview"]["type"]),
        ["string", "null"].into()
    );
    assert_eq!(contact["notePreview"]["maxLength"], 240);
    for path in [BOOKS, CALENDARS] {
        let collection = items(path);
        assert_eq!(collection["accountId"]["type"], "integer");
        assert_eq!(collection["accountLabel"]["type"], "string");
        assert_eq!(
            strings(&collection["nextcloudAccountId"]["type"]),
            ["integer", "null"].into()
        );
        assert_eq!(
            strings(&collection["nextcloudAccountLabel"]["type"]),
            ["string", "null"].into()
        );
        assert_eq!(collection["isDefault"]["type"], "boolean");
    }
}

const SERIES: &str = concat!(
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-ROOT:keep\r\nBEGIN:VEVENT\r\nUID:series\r\n",
    "DTSTART;TZID=Europe/Copenhagen:20270327T090000\r\nDTEND;TZID=Europe/Copenhagen:20270327T100000\r\n",
    "RRULE:FREQ=DAILY;COUNT=4\r\nEXDATE;TZID=Europe/Copenhagen:20270328T090000\r\n",
    "SUMMARY:Recurring planning\r\nX-PROVIDER:keep\r\nBEGIN:VALARM\r\n",
    "ACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Keep this alert\r\nEND:VALARM\r\nEND:VEVENT\r\n",
    "BEGIN:VEVENT\r\nUID:series\r\nRECURRENCE-ID;TZID=Europe/Copenhagen:20270329T090000\r\n",
    "DTSTART;TZID=Europe/Copenhagen:20270329T120000\r\nDTEND;TZID=Europe/Copenhagen:20270329T130000\r\n",
    "SUMMARY:Moved planning\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:series\r\n",
    "RECURRENCE-ID;TZID=Europe/Copenhagen:20270330T090000\r\nSTATUS:CANCELLED\r\n",
    "END:VEVENT\r\nEND:VCALENDAR\r\n",
);

async fn delete(app: &App, owner: &User, path: &str, status: u16) -> Value {
    response(app.mutation(Method::DELETE, path, Some(owner)), status)
        .await
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn dav_conditional_http_mutations_preserve_calendar_and_contact_data() {
    use crate::dav::{ORIGINAL, PERSON, SERVICES, USERNAME};
    use axum::http::StatusCode;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use tokio::{
        sync::Notify,
        time::{Duration, timeout},
    };

    let state = Arc::new(Mutex::new(Writable::default()));
    let source = format!("{CALENDAR}series.ics");
    {
        let mut fixture = state.lock().unwrap();
        fixture.insert(&source, "\"event-1\"", SERIES);
        fixture.insert(
            PERSON,
            "\"card-1\"",
            &CARD
                .replace("EMAIL:", "item1.EMAIL;TYPE=work;X-KEEP=edit:")
                .replace(
                    "X-UNKNOWN:",
                    "item1.X-ABLabel:Colleague\r\nKEY:opaque\r\nX-UNKNOWN:",
                ),
        );
        fixture.insert(
            &format!("{BOOK}weak.vcf"),
            "W/\"weak\"",
            &CARD
                .replace("UID:person", "UID:weak")
                .replace("Åse Example", "Weak"),
        );
    }
    let peer = writable(&state, false).await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("dav-mutations-worker.log"),
    );
    let (owner, other) = app.users().await;
    app.write(Method::POST,SERVICES,Some(&owner),json!({"type":"caldav","label":"Fixture","url":format!("{}{CALENDAR}",peer.origin()),"username":USERNAME,"password":"wrong"}),502).await;
    assert_eq!(app.get(SERVICES, Some(&owner), 200).await, json!([]));
    let cal = add(&app, &owner, &peer, "caldav", CALENDAR).await;
    add(&app, &owner, &peer, "carddav", BOOK).await;
    let cal_id = id(&app.get(CALENDARS, Some(&owner), 200).await[0]);
    let book_id = id(&app.get(BOOKS, Some(&owner), 200).await[0]);
    let event_id = id(&app.get("/api/events", Some(&owner), 200).await[0]);
    let contacts = app.get(CONTACTS, Some(&owner), 200).await;
    assert_eq!(
        elements(
            &app.get(&format!("{CONTACTS}?offset=1"), Some(&owner), 200)
                .await
        ),
        &elements(&contacts)[1..]
    );
    let contact_id = |title| {
        id(elements(&contacts)
            .iter()
            .find(|row| row["summary"]["title"] == title)
            .unwrap())
    };
    let contact_id_real = contact_id("Åse Example");
    let contact = format!("{CONTACTS}/{contact_id_real}");
    let weak = format!("{CONTACTS}/{}", contact_id("Weak"));
    let event_url = format!("{EVENTS}/{event_id}");
    let detail_url = format!("/api/events/{event_id}");
    update(
        &app,
        &other,
        &event_url,
        json!({"summary":"Invisible"}),
        None,
        404,
    )
    .await;
    update(
        &app,
        &owner,
        &contact,
        json!({"displayName":"Stale client"}),
        Some("\"old\""),
        412,
    )
    .await;
    delete(&app, &owner, &weak, 409).await;
    {
        let fixture = state.lock().unwrap();
        assert_eq!(fixture.count("PUT", &source), 0);
        assert_eq!(fixture.count("PUT", PERSON), 0);
        assert_eq!(fixture.count("DELETE", &format!("{BOOK}weak.vcf")), 0);
    }
    for (provider, returned) in [
        (StatusCode::FORBIDDEN, 403),
        (StatusCode::PRECONDITION_FAILED, 409),
        (StatusCode::ACCEPTED, 502),
    ] {
        state.lock().unwrap().fail_write = Some(provider);
        update(
            &app,
            &owner,
            &event_url,
            json!({"summary":"Unconfirmed"}),
            None,
            returned,
        )
        .await;
        let old = app.get(&detail_url, Some(&owner), 200).await;
        assert_eq!(old["raw"], SERIES);
        // A 2xx the server cannot confirm may have been applied, so the reviewed validator is
        // dropped until a refresh reads the provider back.
        let etag = if returned == 502 {
            Value::Null
        } else {
            json!("\"event-1\"")
        };
        assert_eq!(old["etag"], etag);
    }
    wait(&app, &owner, cal, schedule(&app, &owner, cal).await).await;
    assert_eq!(
        app.get(&detail_url, Some(&owner), 200).await["etag"],
        "\"event-1\""
    );
    let hold = format!("{CALENDAR}zzz-held.ics");
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let source_reads = {
        let mut fixture = state.lock().unwrap();
        fixture.fail_write = None;
        fixture.insert(
            &hold,
            "\"hold\"",
            &ORIGINAL.replace("UID:planning", "UID:hold"),
        );
        fixture.omit_tag = Some(source.clone());
        fixture.hold_get = Some((hold.clone(), entered.clone(), release.clone()));
        fixture.count("GET", &source)
    };
    let stale = schedule(&app, &owner, cal).await;
    timeout(Duration::from_secs(8), entered.notified())
        .await
        .unwrap();
    eventually(
        "stale provider snapshot to read the old event",
        Duration::from_secs(5),
        || async { (state.lock().unwrap().count("GET", &source) > source_reads).then_some(()) },
    )
    .await;
    let edited = update(
        &app,
        &owner,
        &event_url,
        json!({"summary":"New planning\nand review"}),
        Some("\"event-1\""),
        200,
    )
    .await["event"]
        .clone();
    release.notify_one();
    wait(&app, &owner, cal, stale).await;
    assert_eq!(app.get(&detail_url, Some(&owner), 200).await, edited);
    {
        let mut fixture = state.lock().unwrap();
        fixture.objects.remove(&hold);
        fixture.omit_tag = None;
        fixture.hold_get = None;
    }
    assert_eq!(edited["id"], event_id);
    assert_ne!(edited["etag"], "\"event-1\"");
    for text in [
        r"SUMMARY:New planning\nand review",
        "X-ROOT:keep",
        "X-PROVIDER:keep",
        "BEGIN:VALARM",
        "DESCRIPTION:Keep this alert",
    ] {
        assert!(string(&edited["raw"]).contains(text));
    }
    app.get("/api/events?start=2027-03-26T00:00:00Z", Some(&owner), 400)
        .await;
    let range = "/api/events?start=2027-03-26T00:00:00Z&end=2027-03-31T00:00:00Z";
    let occurrences = app
        .get(&format!("{range}&collectionId={cal_id}"), Some(&owner), 200)
        .await;
    assert_eq!(occurrences["warnings"], json!([]));
    assert_eq!(occurrences["total"], 2);
    let events = elements(&occurrences["events"]);
    assert_eq!(
        events
            .iter()
            .map(|event| string(&event["start"]))
            .collect::<Vec<_>>(),
        ["2027-03-27T08:00:00Z", "2027-03-29T10:00:00Z"]
    );
    let moved = &events[1];
    assert_eq!(
        app.get(
            &format!("/api/events/{}", string(&moved["id"])),
            Some(&owner),
            200
        )
        .await,
        *moved
    );
    assert_eq!(
        app.get(&format!("{range}&limit=1&offset=1"), Some(&owner), 200)
            .await["events"],
        json!([moved])
    );
    assert_eq!(
        delete(
            &app,
            &owner,
            &format!("{event_url}?occurrence=2027-03-27T08:00:00Z"),
            200
        )
        .await,
        json!({"ok":true})
    );
    assert_eq!(
        app.get(range, Some(&owner), 200).await["events"],
        json!([changed(moved, json!({"etag":"\"modified-2\""}))])
    );
    let created = app
        .write(
            Method::POST,
            EVENTS,
            Some(&owner),
            json!({"summary":"Timezone offset","allDay":false,
       "start":"2027-03-27T12:15:00+02:00","end":"2027-03-27T13:15:00+02:00"}),
            201,
        )
        .await["event"]
        .clone();
    assert!(string(&created["raw"]).contains("DTSTART:20270327T101500Z"));
    assert_eq!(created["collection_id"], cal_id);
    app.write(
        Method::POST,
        EVENTS,
        Some(&owner),
        json!({"summary":"Invalid date","allDay":true,"start":"2027-02-29","end":"2027-03-02"}),
        400,
    )
    .await;
    delete(
        &app,
        &owner,
        &format!("{EVENTS}/{}?occurrence=2027-03-27T10:15:00Z", id(&created)),
        400,
    )
    .await;
    app.get(&format!("/api/events/{}", id(&created)), Some(&owner), 200)
        .await;
    assert_eq!(
        delete(&app, &owner, &format!("{EVENTS}/{}", id(&created)), 200).await,
        json!({"ok":true})
    );
    app.get(&format!("/api/events/{}", id(&created)), Some(&owner), 404)
        .await;
    state.lock().unwrap().mode = Mode::Normalized;
    let old = app.get(&contact, Some(&owner), 200).await;
    let email = elements(&old["fields"])
        .iter()
        .find(|field| field["name"] == "email")
        .unwrap();
    let unknown = elements(&old["fields"])
        .iter()
        .find(|field| field["name"] == "x-unknown")
        .unwrap();
    let pixel = photo([255, 0, 0]);
    let saved=update(&app,&owner,&contact,json!({"displayName":"Åse Edited","fields":[changed(email,json!({"value":["new@example.test"]})),unknown],
        "photo":format!("data:image/png;base64,{}",STANDARD.encode(&pixel))}),Some("\"card-1\""),200).await["contact"].clone();
    assert_eq!(saved["version"], saved["etag"]);
    assert_ne!(saved["etag"], "\"card-1\"");
    assert_eq!(saved["displayName"], "Åse Edited");
    let raw = string(&saved["raw"]);
    assert_eq!(raw.matches("X-NORMALIZED:provider").count(), 1);
    for text in [
        "X-UNKNOWN:preserved",
        "KEY:opaque",
        "X-ABLabel:Colleague",
        "X-KEEP=edit",
    ] {
        assert!(raw.contains(text));
    }
    let lookup = "/api/contacts/lookup?email=NEW%40example.test";
    assert_eq!(
        app.get(lookup, Some(&owner), 200).await["contact"],
        json!({"id":contact_id_real,"name":"Åse Edited"})
    );
    assert!(app.get(lookup, Some(&other), 200).await["contact"].is_null());
    let photo = format!("{contact}/photo");
    let request = || {
        app.request(Method::GET, &photo)
            .header("Cookie", &owner.cookie)
    };
    let reply = response(request(), 200).await;
    let tag = reply.headers()["ETag"].clone();
    assert_eq!(reply.headers()["Content-Type"], "image/png");
    assert_eq!(reply.bytes().await.unwrap().as_ref(), pixel);
    app.get(&photo, Some(&other), 404).await;
    response(request().header("If-None-Match", tag), 304).await;
    update(&app, &owner, &contact, json!({"photo":null}), None, 200).await;
    app.get(&photo, Some(&owner), 404).await;
    // A custom field is editable, so a field list that omits it removes it like a supported field.
    let shown = app.get(&contact, Some(&owner), 200).await;
    let kept: Vec<_> = elements(&shown["fields"])
        .iter()
        .filter(|field| field["name"] != "x-unknown")
        .collect();
    let saved = update(&app, &owner, &contact, json!({"fields":kept}), None, 200).await;
    let raw = string(&saved["contact"]["raw"]);
    assert!(!raw.contains("X-UNKNOWN"), "{raw}");
    for text in ["KEY:opaque", "X-ABLabel:Colleague", "new@example.test"] {
        assert!(raw.contains(text), "{raw}");
    }
    state.lock().unwrap().mode = Mode::Normal;
    let new=app.write(Method::POST,CONTACTS,Some(&owner),json!({"addressBookId":book_id,"fields":[{"name":"email","value":["created@example.test"]}]}),201).await;
    assert_eq!(new["contact"]["displayName"], "created@example.test");
    assert_eq!(new["contact"]["addressBookId"], book_id);
    let stale = std::mem::replace(
        &mut state.lock().unwrap().objects.get_mut(PERSON).unwrap().0,
        "\"external-change\"".into(),
    );
    delete(&app, &owner, &contact, 409).await;
    assert_eq!(app.get(&contact, Some(&owner), 200).await["etag"], stale);
    state.lock().unwrap().objects.remove(PERSON);
    assert_eq!(
        delete(&app, &owner, &contact, 200).await,
        json!({"ok":true})
    );
    app.get(&contact, Some(&owner), 404).await;
    add(&app, &owner, &peer, "caldav", OTHER).await;
    let calendars = app.get(CALENDARS, Some(&owner), 200).await;
    let dest = id(elements(&calendars)
        .iter()
        .find(|row| row["name"] == "Other")
        .unwrap());
    let copied = format!("{OTHER}series.ics");
    state.lock().unwrap().fail_get = Some(copied.clone());
    update(
        &app,
        &owner,
        &event_url,
        json!({"calendarId":dest}),
        None,
        502,
    )
    .await;
    assert_eq!(state.lock().unwrap().count("DELETE", &source), 0);
    assert_eq!(
        app.get(&detail_url, Some(&owner), 200).await["id"],
        event_id
    );
    {
        let mut fixture = state.lock().unwrap();
        fixture.objects.remove(&copied);
        fixture.fail_get = None;
        fixture.fail_delete = Some(source.clone());
    }
    let partial = update(
        &app,
        &owner,
        &event_url,
        json!({"calendarId":dest,"summary":"Moved across accounts"}),
        None,
        200,
    )
    .await;
    assert!(partial["warning"].is_string());
    assert_eq!(state.lock().unwrap().count("DELETE", &source), 1);
    assert_eq!(partial["event"]["collection_id"], dest);
    assert!(string(&partial["event"]["raw"]).contains("X-PROVIDER:keep"));
    app.get(&detail_url, Some(&owner), 200).await;
    assert_eq!(
        delete(
            &app,
            &owner,
            &format!("{EVENTS}/{}", id(&partial["event"])),
            200
        )
        .await,
        json!({"ok":true})
    );
    state.lock().unwrap().fail_delete = None;
    // The failed source DELETE dropped the reviewed validator; read the provider back first.
    assert_eq!(
        app.get(&detail_url, Some(&owner), 200).await["etag"],
        Value::Null
    );
    wait(&app, &owner, cal, schedule(&app, &owner, cal).await).await;
    let moved = update(
        &app,
        &owner,
        &event_url,
        json!({"calendarId":dest}),
        None,
        200,
    )
    .await;
    assert!(moved.get("warning").is_none());
    assert_eq!(moved["event"]["collection_id"], dest);
    app.get(&detail_url, Some(&owner), 404).await;
    let moved_id = id(&moved["event"]);
    let moved_url = format!("{EVENTS}/{moved_id}");
    assert_eq!(
        delete(
            &app,
            &owner,
            &format!("{moved_url}?occurrence=2027-03-29T10:00:00Z"),
            200
        )
        .await,
        json!({"ok":true})
    );
    assert_eq!(app.get(range, Some(&owner), 200).await["total"], 0);
    assert!(
        !string(
            &app.get(&format!("/api/events/{moved_id}"), Some(&owner), 200)
                .await["raw"]
        )
        .contains("RECURRENCE-ID;TZID=Europe/Copenhagen:20270329T090000")
    );
    assert_eq!(
        delete(&app, &owner, &moved_url, 200).await,
        json!({"ok":true})
    );
    assert_eq!(app.get(range, Some(&owner), 200).await["total"], 0);
}

#[tokio::test]
async fn dav_interrupted_http_writes_drop_reviewed_etag_and_schedule_refresh() {
    use crate::{
        dav::{ORIGINAL, PERSON},
        dav_remote::{register, seed_collection, seed_object, tls_origin},
        imap_http::provider_env,
    };
    use axum::http::StatusCode;
    use sqlx::SqlitePool;

    const FUTURE: i64 = 5_000_000_000;
    const TAG: &str = "\"seed-1\"";
    async fn due(db: &SqlitePool, service: i64) -> i64 {
        sqlx::query_scalar("SELECT next_sync_at FROM accounts WHERE id=?")
            .bind(service)
            .fetch_one(db)
            .await
            .unwrap()
    }
    async fn cached_tag(db: &SqlitePool, object: i64) -> Option<String> {
        sqlx::query_scalar("SELECT etag FROM items WHERE id=?")
            .bind(object)
            .fetch_one(db)
            .await
            .unwrap()
    }
    async fn not_due(db: &SqlitePool) {
        sqlx::query("UPDATE accounts SET next_sync_at=?")
            .bind(FUTURE)
            .execute(db)
            .await
            .unwrap();
    }

    let state = Arc::new(Mutex::new(Writable::default()));
    let event_path = format!("{CALENDAR}planning.ics");
    {
        let mut fixture = state.lock().unwrap();
        fixture.insert(&event_path, TAG, ORIGINAL);
        fixture.insert(PERSON, TAG, CARD);
    }
    let peer = writable(&state, true).await;
    let base = tls_origin(&peer);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, _) = app.users().await;
    let cal = register(&app, &owner, "caldav", &format!("{base}{CALENDAR}")).await;
    let book = register(&app, &owner, "carddav", &format!("{base}{BOOK}")).await;
    let db = app.db(Some(&owner)).await;
    let cal_id = seed_collection(&db, cal, &format!("{base}{CALENDAR}"), true).await;
    let book_id = seed_collection(&db, book, &format!("{base}{BOOK}"), true).await;
    let event = seed_object(&db, cal_id, &format!("{base}{event_path}"), TAG, ORIGINAL).await;
    let contact = seed_object(&db, book_id, &format!("{base}{PERSON}"), TAG, CARD).await;

    // A provider 5xx after a reviewed PUT: the write may have landed.
    not_due(&db).await;
    state.lock().unwrap().fail_write = Some(StatusCode::SERVICE_UNAVAILABLE);
    let problem = update(
        &app,
        &owner,
        &format!("{EVENTS}/{event}"),
        json!({"summary":"Maybe saved"}),
        Some(TAG),
        502,
    )
    .await;
    assert_eq!(
        problem,
        json!({"message":"The DAV provider request could not be completed."})
    );
    assert_eq!(cached_tag(&db, event).await, None);
    assert_eq!(due(&db, cal).await, -1);

    // A lost acknowledgment for a new object: no cached validator, but a refresh is due.
    not_due(&db).await;
    {
        let mut fixture = state.lock().unwrap();
        fixture.fail_write = None;
        fixture.mode = Mode::LoseAck;
    }
    app.write(
        Method::POST,
        EVENTS,
        Some(&owner),
        json!({"summary":"Lost ack","allDay":true,"start":"2027-01-04","end":"2027-01-05"}),
        502,
    )
    .await;
    assert_eq!(due(&db, cal).await, -1);
    state.lock().unwrap().mode = Mode::Normal;

    // A DELETE interrupted after the provider removed the object.
    not_due(&db).await;
    state.lock().unwrap().disconnect_delete = Some(PERSON.into());
    let problem = delete(&app, &owner, &format!("{CONTACTS}/{contact}"), 502).await;
    assert_eq!(
        problem,
        json!({"message":"The DAV provider request could not be completed."})
    );
    assert!(!state.lock().unwrap().objects.contains_key(PERSON));
    assert_eq!(cached_tag(&db, contact).await, None);
    assert_eq!(due(&db, book).await, -1);
    assert_eq!(due(&db, cal).await, FUTURE);
}
