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
    dav::{CARD, ORIGINAL, PASSWORD, row},
    dav_remote::{
        changed, escape, parse_xml, register, seed_collection, seed_object, tls_http, tls_origin,
    },
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    nextcloud_peer::{
        BOOK, CALENDAR, CARD_HOME, DAV, DETAIL, HOME, Nextcloud, PRINCIPAL, TRASH, link, linked,
        nc_xml,
    },
    openapi::elements,
    provider::{HttpRequest, Peer},
    support::{App, Process, eventually},
};

const CAL_DELETE: &str = "calendar_collection_delete";
const CARD_DELETE: &str = "contacts_collection_delete";
const CAL_LOCK: &str = "calendar_object_lock";
const CARD_LOCK: &str = "contacts_object_lock";
const EVENT: &str = "/cloud/remote.php/dav/calendars/real%40fixture/personal/planning.ics";
const CONTACT: &str =
    "/cloud/remote.php/dav/addressbooks/users/real%40fixture/contacts/fixture.vcf";
const TAG: &str = "\"object-version\"";
const BOOK_TAG: &str = "\"collection-version\"";

struct Lock {
    token: String,
    owner: String,
    timeout: &'static str,
}

struct Reviewed {
    remote: Nextcloud,
    deleted: BTreeSet<String>,
    collection_tags: BTreeMap<&'static str, &'static str>,
    locks: BTreeMap<String, Lock>,
    lock_supported: bool,
    unbind: bool,
    allow_delete: bool,
    retention: i32,
    disable_trash: bool,
    delete_mode: &'static str,
    lock_mode: &'static str,
    owner_override: Option<String>,
    bad_member: Option<String>,
}

impl Default for Reviewed {
    fn default() -> Self {
        let mut remote = Nextcloud::default();
        for (path, raw) in [(EVENT, ORIGINAL), (CONTACT, CARD)] {
            remote.objects.insert(path.into(), (TAG.into(), raw.into()));
        }
        Self {
            remote,
            deleted: BTreeSet::new(),
            collection_tags: [(BOOK, BOOK_TAG)].into(),
            locks: BTreeMap::new(),
            lock_supported: true,
            unbind: true,
            allow_delete: true,
            retention: 3600,
            disable_trash: false,
            delete_mode: "",
            lock_mode: "",
            owner_override: None,
            bad_member: None,
        }
    }
}

impl Reviewed {
    fn collection_row(&self, path: &str) -> String {
        let kind = if path == CALENDAR {
            "<c:calendar/>"
        } else {
            "<a:addressbook/>"
        };
        let owner = self.owner_override.as_deref().unwrap_or(PRINCIPAL);
        let tag = self
            .collection_tags
            .get(path)
            .map_or_else(String::new, |tag| {
                format!("<d:getetag>{}</d:getetag>", escape(tag))
            });
        row(path,&format!("<d:resourcetype><d:collection/>{kind}</d:resourcetype><d:displayname>Reviewed collection</d:displayname>
            <d:owner><d:href>{}</d:href></d:owner><d:current-user-principal><d:href>{PRINCIPAL}</d:href></d:current-user-principal>
            <d:sync-token>urn:fixture:collection-version</d:sync-token>{tag}",escape(owner)))
    }

    fn lock_row(&self, path: &str) -> String {
        let active=self.locks.get(path).map_or_else(String::new,|lock|{
            format!("<d:activelock><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype><d:depth>0</d:depth>
                <d:owner><d:href>{}</d:href></d:owner><d:timeout>{}</d:timeout><d:lockroot><d:href>{path}</d:href></d:lockroot>
                <d:locktoken><d:href>{}</d:href></d:locktoken></d:activelock>",lock.owner,lock.timeout,lock.token)
        });
        row(path,&format!("<d:resourcetype/><d:getetag>{}</d:getetag><d:supportedlock><d:lockentry><d:lockscope><d:exclusive/></d:lockscope>
            <d:locktype><d:write/></d:locktype></d:lockentry></d:supportedlock><d:lockdiscovery>{active}</d:lockdiscovery>",escape(&self.remote.objects[path].0)))
    }

    fn calls(&self, method: &str) -> usize {
        self.remote
            .calls
            .iter()
            .filter(|(m, _, _)| m == method)
            .count()
    }

    fn reply(&mut self, request: HttpRequest) -> Response {
        if !self.remote.authorize(&request) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let path = request.uri.path();
        let method = request.method.as_str();
        match (method, path) {
            ("PROPFIND", HOME | CARD_HOME) => {
                let privilege = if self.unbind {
                    "<d:unbind/>"
                } else {
                    "<d:read/>"
                };
                let folder = if path == HOME { CALENDAR } else { BOOK };
                let mut rows = vec![row(
                    path,
                    &format!(
                        "<d:resourcetype><d:collection/></d:resourcetype><d:current-user-privilege-set><d:privilege>{privilege}</d:privilege></d:current-user-privilege-set>"
                    ),
                )];
                if request.headers["depth"] == "1"
                    && (!self.deleted.contains(folder) || self.delete_mode == "ambiguous-home")
                {
                    rows.push(self.collection_row(folder));
                }
                nc_xml(rows)
            }
            ("PROPFIND", TRASH) => nc_xml([row(
                path,
                &format!(
                    "<d:resourcetype><d:collection/><n:trash-bin/></d:resourcetype>
                <n:trash-bin-retention-duration>{}</n:trash-bin-retention-duration>",
                    self.retention
                ),
            )]),
            ("PROPFIND", CALENDAR | BOOK) => {
                if self.deleted.contains(path) {
                    return StatusCode::NOT_FOUND.into_response();
                }
                let mut rows = vec![self.collection_row(path)];
                if request.headers["depth"] == "1" {
                    rows.extend(
                        self.remote
                            .objects
                            .iter()
                            .filter(|(url, _)| url.starts_with(path))
                            .map(|(url, (tag, _))| {
                                row(
                                    url,
                                    &format!(
                                        "<d:resourcetype/><d:getetag>{}</d:getetag>",
                                        escape(tag)
                                    ),
                                )
                            }),
                    );
                    if let Some(bad) = &self.bad_member {
                        rows.push(row(
                            &escape(bad),
                            &format!("<d:resourcetype/><d:getetag>{}</d:getetag>", escape(TAG)),
                        ));
                    }
                } else if path == CALENDAR && self.disable_trash {
                    self.retention = 0;
                }
                nc_xml(rows)
            }
            ("PROPFIND", _) if self.remote.objects.contains_key(path) => {
                assert_eq!(request.headers["depth"], "0");
                nc_xml([self.lock_row(path)])
            }
            ("OPTIONS", CALENDAR | BOOK) => {
                let allow = if self.allow_delete {
                    "OPTIONS, PROPFIND, DELETE"
                } else {
                    "OPTIONS, PROPFIND"
                };
                (
                    StatusCode::OK,
                    [
                        ("DAV", "1, calendar-access, nc-calendar-trashbin"),
                        ("Allow", allow),
                    ],
                )
                    .into_response()
            }
            ("OPTIONS", _) => {
                let classes = if self.lock_supported { "1, 2" } else { "1" };
                (
                    StatusCode::OK,
                    [
                        ("DAV", classes),
                        ("Allow", "GET, OPTIONS, PROPFIND, LOCK, UNLOCK"),
                    ],
                )
                    .into_response()
            }
            ("DELETE", CALENDAR | BOOK) => {
                let condition = request
                    .headers
                    .get(header::IF_MATCH)
                    .map(|tag| tag.to_str().unwrap());
                if condition != self.collection_tags.get(path).copied()
                    || self.delete_mode == "provider-stale"
                {
                    (StatusCode::PRECONDITION_FAILED, DETAIL).into_response()
                } else {
                    match self.delete_mode {
                        "rejected" => (StatusCode::FORBIDDEN, DETAIL).into_response(),
                        "multistatus" => (
                            StatusCode::MULTI_STATUS,
                            "<d:multistatus xmlns:d=\"DAV:\"><d:response>",
                        )
                            .into_response(),
                        "no-effect" => StatusCode::NO_CONTENT.into_response(),
                        _ => {
                            self.deleted.insert(path.into());
                            StatusCode::NO_CONTENT.into_response()
                        }
                    }
                }
            }
            ("LOCK", _) => {
                assert_eq!(request.headers["depth"], "0");
                assert_eq!(request.headers["timeout"], "Second-300");
                let xml = parse_xml(&request.body);
                assert!(xml.is(DAV, "lockinfo"));
                xml.child(DAV, "lockscope").child(DAV, "exclusive");
                xml.child(DAV, "locktype").child(DAV, "write");
                let owner = xml.child(DAV, "owner").child(DAV, "href").text.clone();
                assert!(owner.starts_with("urn:uuid:"));
                if request.headers[header::IF_MATCH] != self.remote.objects[path].0 {
                    return (StatusCode::PRECONDITION_FAILED, DETAIL).into_response();
                }
                if self.locks.contains_key(path) {
                    return (StatusCode::LOCKED, DETAIL).into_response();
                }
                let token = format!("opaquelocktoken:{}", uuid::Uuid::new_v4());
                if self.lock_mode != "no-effect" {
                    self.locks.insert(
                        path.into(),
                        Lock {
                            token: token.clone(),
                            owner,
                            timeout: if self.lock_mode == "overlong" {
                                "Infinite"
                            } else {
                                "Second-300"
                            },
                        },
                    );
                }
                (StatusCode::OK, [("Lock-Token", format!("<{token}>"))]).into_response()
            }
            ("UNLOCK", _) => {
                assert_eq!(
                    request.headers["Lock-Token"],
                    format!("<{}>", self.locks[path].token)
                );
                if self.lock_mode != "unlock-no-effect" {
                    self.locks.remove(path);
                }
                StatusCode::NO_CONTENT.into_response()
            }
            ("PUT", _) => {
                let conditional = format!("(<{}>)", self.locks[path].token);
                if request
                    .headers
                    .get("If")
                    .is_none_or(|value| value != &conditional)
                {
                    return (StatusCode::LOCKED, DETAIL).into_response();
                }
                if request.headers[header::IF_MATCH] != self.remote.objects[path].0 {
                    return (StatusCode::PRECONDITION_FAILED, DETAIL).into_response();
                }
                let raw = String::from_utf8(request.body.to_vec()).unwrap();
                let tag = "\"updated-version\"";
                self.remote.objects.insert(path.into(), (tag.into(), raw));
                (StatusCode::NO_CONTENT, [(header::ETAG, tag)]).into_response()
            }
            _ => self
                .remote
                .ordinary(&request, "1, calendar-access, nc-calendar-trashbin"),
        }
    }
}

async fn peer(state: &Arc<Mutex<Reviewed>>) -> Peer {
    let state = state.clone();
    tls_http(move |request| {
        let state = state.clone();
        async move { Some(state.lock().unwrap().reply(request)) }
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

async fn seed(
    db: &SqlitePool,
    service: i64,
    origin: &str,
    folder: &str,
    object: &str,
    raw: &str,
) -> (i64, i64) {
    let collection = seed_collection(db, service, &format!("{origin}{folder}"), true).await;
    let id = seed_object(db, collection, &format!("{origin}{object}"), TAG, raw).await;
    (collection, id)
}

fn acquire(id: i64, tag: &str) -> Value {
    json!({"operation":"acquire","objectId":id,"etag":tag})
}
fn deletion(cid: i64) -> Value {
    json!({"collectionId":cid})
}
async fn preview(app: &App, token: &str, name: &str, cid: i64) -> Value {
    let reply = data(app, token, name, deletion(cid)).await;
    assert_eq!(reply["state"], "review-required");
    reply
}
async fn confirm(app: &App, token: &str, name: &str, cid: i64, review: &Value) -> Value {
    data(
        app,
        token,
        name,
        json!({"collectionId":cid,"review":review}),
    )
    .await
}

#[tokio::test]
async fn mcp_dav_reviewed_deletes_and_object_lock_leases_require_current_provider_evidence() {
    let first = Arc::new(Mutex::new(Reviewed::default()));
    let second = Arc::new(Mutex::new(Reviewed::default()));
    let a = peer(&first).await;
    let b = peer(&second).await;
    let a_url = tls_origin(&a);
    let b_url = tls_origin(&b);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let cal = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let card = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read", "contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.write", "contacts.write"]).await;
    let primary = link(&app, &owner, &a_url).await;
    let secondary = link(&app, &owner, &b_url).await;
    let svc = linked(&primary, "caldav");
    let generic = register(&app, &owner, "caldav", &format!("{a_url}{CALENDAR}")).await;
    let db = app.db(Some(&owner)).await;
    let (calendar, event) = seed(&db, svc, &a_url, CALENDAR, EVENT, ORIGINAL).await;
    let (book, contact) = seed(
        &db,
        linked(&primary, "carddav"),
        &a_url,
        BOOK,
        CONTACT,
        CARD,
    )
    .await;
    let (other_calendar, other_event) = seed(
        &db,
        linked(&secondary, "caldav"),
        &b_url,
        CALENDAR,
        EVENT,
        ORIGINAL,
    )
    .await;
    let (generic, _) = seed(&db, generic, &a_url, CALENDAR, EVENT, ORIGINAL).await;
    sqlx::query("INSERT OR REPLACE INTO configuration(key,value) VALUES('calendar.syncIntervalMinutes','0')")
        .execute(&db)
        .await
        .unwrap();
    let spec = app.get("/openapi.json", None, 200).await;
    let contract = &spec["components"]["schemas"]["ToolCallParams"]["oneOf"];
    for (token, name, scope, model) in [
        (
            &cal,
            CAL_DELETE,
            "calendar.write",
            "CollectionDeleteRequest",
        ),
        (
            &card,
            CARD_DELETE,
            "contacts.write",
            "CollectionDeleteRequest",
        ),
        (&cal, CAL_LOCK, "calendar.write", "ObjectLockRequest"),
        (&card, CARD_LOCK, "contacts.write", "ObjectLockRequest"),
    ] {
        let tools = listing(&app, token).await;
        assert_eq!(tools[name]["_meta"]["postroom/scope"], scope);
        assert!(!listing(&app, &reader).await.contains_key(name));
        invalid(&app, &reader, name, json!({})).await;
        let entry = elements(contract)
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            entry["properties"]["arguments"]["$ref"],
            format!("#/components/schemas/{model}")
        );
    }
    assert_eq!(
        listing(&app, &cal).await[CAL_LOCK]["outputSchema"]["properties"]["lease"]["maxLength"],
        768
    );
    let before =
        first.lock().unwrap().remote.calls.len() + second.lock().unwrap().remote.calls.len();
    for (token, name, args) in [
        (&outsider, CAL_DELETE, deletion(calendar)),
        (&outsider, CAL_LOCK, acquire(event, TAG)),
        (&cal, CAL_DELETE, deletion(book)),
        (&cal, CAL_DELETE, deletion(generic)),
        (
            &cal,
            CAL_DELETE,
            changed(&deletion(calendar), json!({"url":"https://example.test/"})),
        ),
        (&cal, CAL_LOCK, acquire(event, "W/\"weak\"")),
        (&cal, CAL_LOCK, acquire(event, "*")),
        (
            &cal,
            CAL_LOCK,
            changed(&acquire(event, TAG), json!({"headers":{}})),
        ),
        (&card, CARD_LOCK, acquire(event, TAG)),
    ] {
        invalid(&app, token, name, args).await;
    }
    assert_eq!(
        first.lock().unwrap().remote.calls.len() + second.lock().unwrap().remote.calls.len(),
        before
    );
    for mode in ["owner", "retention", "allow", "unbind", "member"] {
        {
            let mut f = first.lock().unwrap();
            match mode {
                "owner" => f.owner_override = Some("/wrong/principals/users/other/".into()),
                "retention" => f.retention = 0,
                "allow" => f.allow_delete = false,
                "unbind" => f.unbind = false,
                _ => f.bad_member = Some(format!("{b_url}{EVENT}")),
            }
        }
        invalid(&app, &cal, CAL_DELETE, deletion(calendar)).await;
        let mut f = first.lock().unwrap();
        f.owner_override = None;
        f.retention = 3600;
        f.allow_delete = true;
        f.unbind = true;
        f.bad_member = None;
    }
    first.lock().unwrap().collection_tags.remove(BOOK);
    invalid(&app, &card, CARD_DELETE, deletion(book)).await;
    first.lock().unwrap().collection_tags.insert(BOOK, BOOK_TAG);
    for f in [&first, &second] {
        assert_eq!(f.lock().unwrap().calls("DELETE"), 0);
    }

    for (token, name, id, path, put) in [
        (&cal, CAL_LOCK, event, EVENT, "calendar_object_put"),
        (&card, CARD_LOCK, contact, CONTACT, "contacts_object_put"),
    ] {
        let old = acquire(id, TAG);
        let before = first.lock().unwrap().calls("LOCK");
        let result = data(&app, token, name, old.clone()).await;
        assert_eq!(result["state"], "acquired");
        assert_eq!(result["expiresInSeconds"], 300);
        let lease = &result["lease"];
        assert!(lease.is_string() && !result.to_string().contains("opaquelocktoken"));
        assert_eq!(data(&app, token, name, old).await["state"], "busy");
        assert_eq!(first.lock().unwrap().calls("LOCK"), before + 1);
        let replace = json!({"operation":"replace","id":id,"etag":TAG});
        let document = first.lock().unwrap().remote.objects[path]
            .1
            .replace("Original", "Reviewed")
            .replace("Example", "Updated");
        let denied = data(&app, token, put, json!({"target":replace,"data":document})).await;
        assert_eq!(denied["state"], "rejected");
        assert_eq!(denied["providerStatus"], 423);
        assert_eq!(
            data(
                &app,
                token,
                put,
                json!({"target":changed(&replace,json!({"lease":"malformed"})),"data":document})
            )
            .await["state"],
            "rejected"
        );
        let saved = data(
            &app,
            token,
            put,
            json!({"target":changed(&replace,json!({"lease":lease})),"data":document}),
        )
        .await;
        assert_eq!(saved["state"], "confirmed");
        assert_eq!(first.lock().unwrap().remote.objects[path].1, document);
        let release = json!({"operation":"release","objectId":id,"lease":lease});
        if id == event {
            let before = second.lock().unwrap().remote.calls.len();
            assert_eq!(
                data(
                    &app,
                    token,
                    name,
                    changed(&release, json!({"objectId":other_event}))
                )
                .await["state"],
                "stale"
            );
            assert_eq!(second.lock().unwrap().remote.calls.len(), before);
        }
        assert_eq!(
            data(&app, token, name, release.clone()).await["state"],
            "released"
        );
        assert!(!first.lock().unwrap().locks.contains_key(path));
        assert_eq!(data(&app, token, name, release).await["state"], "not-held");
    }
    let previous = first.lock().unwrap().remote.objects[EVENT].clone();
    let acquire = acquire(event, &previous.0);
    let before = first.lock().unwrap().calls("LOCK");
    first
        .lock()
        .unwrap()
        .remote
        .objects
        .insert(EVENT.into(), ("\"newer\"".into(), ORIGINAL.into()));
    assert_eq!(
        data(&app, &cal, CAL_LOCK, acquire.clone()).await["state"],
        "stale"
    );
    {
        let mut fixture = first.lock().unwrap();
        fixture
            .remote
            .objects
            .insert(EVENT.into(), previous.clone());
        fixture.lock_supported = false;
    }
    assert_eq!(
        data(&app, &cal, CAL_LOCK, acquire.clone()).await["state"],
        "unsupported"
    );
    first.lock().unwrap().lock_supported = true;
    assert_eq!(first.lock().unwrap().calls("LOCK"), before);
    for (mode, expected) in [("no-effect", "uncertain"), ("overlong", "unsupported")] {
        first.lock().unwrap().lock_mode = mode;
        let reply = data(&app, &cal, CAL_LOCK, acquire.clone()).await;
        assert_eq!(reply["state"], expected);
        assert!(reply["lease"].is_null());
        assert!(!first.lock().unwrap().locks.contains_key(EVENT));
    }
    first.lock().unwrap().lock_mode = "";
    let lease = data(&app, &cal, CAL_LOCK, acquire).await["lease"].clone();
    let release = json!({"operation":"release","objectId":event,"lease":lease});
    first.lock().unwrap().lock_mode = "unlock-no-effect";
    assert_eq!(
        data(&app, &cal, CAL_LOCK, release.clone()).await["state"],
        "uncertain"
    );
    assert!(first.lock().unwrap().locks.contains_key(EVENT));
    first.lock().unwrap().lock_mode = "";
    assert_eq!(
        data(&app, &cal, CAL_LOCK, release).await["state"],
        "released"
    );
    let review = preview(&app, &cal, CAL_DELETE, calendar).await;
    assert_eq!(review["preview"]["mode"], "trash");
    assert!(review["preview"]["collectionEtag"].is_null());
    assert_eq!(
        review["preview"]["members"],
        json!([{"untrustedFilename":"planning.ics","etag":previous.0,"objectId":event}])
    );
    assert_eq!(
        confirm(&app, &cal, CAL_DELETE, other_calendar, &review["review"]).await["state"],
        "stale"
    );
    assert_eq!(second.lock().unwrap().calls("DELETE"), 0);
    first
        .lock()
        .unwrap()
        .remote
        .objects
        .insert(EVENT.into(), ("\"newer\"".into(), ORIGINAL.into()));
    assert_eq!(
        confirm(&app, &cal, CAL_DELETE, calendar, &review["review"]).await["state"],
        "stale"
    );
    assert_eq!(first.lock().unwrap().calls("DELETE"), 0);
    first
        .lock()
        .unwrap()
        .remote
        .objects
        .insert(EVENT.into(), previous);
    let review = preview(&app, &cal, CAL_DELETE, calendar).await;
    first.lock().unwrap().disable_trash = true;
    assert_eq!(
        confirm(&app, &cal, CAL_DELETE, calendar, &review["review"]).await["state"],
        "stale"
    );
    {
        let mut fixture = first.lock().unwrap();
        assert_eq!(fixture.calls("DELETE"), 0);
        fixture.disable_trash = false;
        fixture.retention = 3600;
    }
    let cached = || async {
        sqlx::query_scalar::<_, i64>("SELECT id FROM items WHERE collection_id=?")
            .bind(calendar)
            .fetch_all(&db)
            .await
            .unwrap()
    };
    for (mode, expected, code, refresh) in [
        ("provider-stale", "stale", 412, "not-requested"),
        ("rejected", "rejected", 403, "not-requested"),
        ("multistatus", "uncertain", 207, "queued"),
        ("no-effect", "uncertain", 204, "queued"),
        ("ambiguous-home", "uncertain", 204, "queued"),
    ] {
        let before = first.lock().unwrap().calls("DELETE");
        let review = preview(&app, &cal, CAL_DELETE, calendar).await;
        first.lock().unwrap().delete_mode = mode;
        let result = confirm(&app, &cal, CAL_DELETE, calendar, &review["review"]).await;
        assert_eq!(result["state"], expected, "{mode}: {result}");
        assert_eq!(result["providerStatus"], code);
        assert_eq!(result["refresh"], refresh);
        assert_eq!(cached().await, [event]);
        let mut f = first.lock().unwrap();
        assert_eq!(f.calls("DELETE"), before + 1);
        f.deleted.remove(CALENDAR);
        f.delete_mode = "";
    }
    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("reviewed-worker.log"),
    );
    eventually(
        "initial calendar refresh",
        Duration::from_secs(30),
        || async {
            sqlx::query_scalar::<_, i64>(
                "SELECT last_synced_at FROM accounts WHERE id=? AND last_synced_at IS NOT NULL",
            )
            .bind(svc)
            .fetch_optional(&db)
            .await
            .unwrap()
        },
    )
    .await;
    worker.terminate().await;
    let queue = app.db(None).await;
    sqlx::query("CREATE TRIGGER reject_reviewed_refresh BEFORE INSERT ON river_job WHEN NEW.kind='sync_dav' BEGIN SELECT RAISE(FAIL,'synthetic queue failure'); END").execute(&queue).await.unwrap();
    let review = preview(&app, &cal, CAL_DELETE, calendar).await;
    let result = confirm(&app, &cal, CAL_DELETE, calendar, &review["review"]).await;
    assert_eq!(result["state"], "confirmed");
    assert_eq!(result["refresh"], "scheduled");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT next_sync_at FROM accounts WHERE id=?")
            .bind(svc)
            .fetch_one(&db)
            .await
            .unwrap(),
        -1
    );
    assert_eq!(cached().await, [event]);
    sqlx::query("DROP TRIGGER reject_reviewed_refresh")
        .execute(&queue)
        .await
        .unwrap();
    let review = preview(&app, &card, CARD_DELETE, book).await;
    assert_eq!(review["preview"]["mode"], "permanent");
    assert_eq!(review["preview"]["collectionEtag"], BOOK_TAG);
    assert_eq!(
        confirm(&app, &card, CARD_DELETE, book, &review["review"]).await["state"],
        "confirmed"
    );
    assert_eq!(
        first
            .lock()
            .unwrap()
            .remote
            .calls
            .iter()
            .rev()
            .find(|(method, _, _)| method == "DELETE")
            .unwrap()
            .2
            .as_deref(),
        Some(BOOK_TAG)
    );
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    let _worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("reviewed-recovery-worker.log"),
    );
    eventually(
        "independent refresh of deleted DAV collections",
        Duration::from_secs(30),
        || async {
            let count: i64 =
                sqlx::query_scalar("SELECT count(*) FROM collections WHERE id IN (?,?)")
                    .bind(calendar)
                    .bind(book)
                    .fetch_one(&db)
                    .await
                    .unwrap();
            (count == 0).then_some(())
        },
    )
    .await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM items WHERE id IN (?,?)")
            .bind(contact)
            .bind(event)
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
}
