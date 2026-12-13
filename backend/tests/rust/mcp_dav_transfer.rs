use std::sync::{Arc, Mutex};

use axum::{
    http::{StatusCode, header},
    response::IntoResponse,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    dav::{CARD, ORIGINAL, PASSWORD, USERNAME},
    dav_remote::{basic, changed, seed_collection, seed_object, tls_http, tls_origin},
    dav_writable::{Call, Mode, PRIVATE, Writable, handle},
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    openapi::{elements, strings},
    provider::Peer,
    support::{App, User, fixture_secrets},
};

const CAL: &str = "calendar_transfer";
const CARDS: &str = "contacts_transfer";
const TAG: &str = "\"reviewed-tag\"";

struct TransferPeer {
    name: &'static str,
    origin: String,
    state: Arc<Mutex<Writable>>,
    _peer: Peer,
}

impl TransferPeer {
    async fn start(
        name: &'static str,
        seq: Arc<std::sync::atomic::AtomicUsize>,
        source: Option<Arc<Mutex<Writable>>>,
    ) -> Self {
        let state = Arc::new(Mutex::new(Writable::default()));
        state.lock().unwrap().sequence = seq;
        let peer = tls_http({
            let local = state.clone();
            move |mut request| {
                let local = local.clone();
                let source = source.clone();
                async move {
                    if request.headers[header::AUTHORIZATION] != basic(name, PASSWORD) {
                        return Some(StatusCode::UNAUTHORIZED.into_response());
                    }
                    if let Some(source) = source
                        && request.method == "PUT"
                        && request.uri.path().ends_with("/source-updated.ics")
                    {
                        let mut source = source.lock().unwrap();
                        let previous = source.objects["/calendars/source/source-updated.ics"]
                            .1
                            .clone();
                        source.insert(
                            "/calendars/source/source-updated.ics",
                            "\"new-source-tag\"",
                            &previous.replace("SUMMARY:Original", "SUMMARY:Concurrent"),
                        );
                    }
                    request.headers.insert(
                        header::AUTHORIZATION,
                        basic(USERNAME, PASSWORD).parse().unwrap(),
                    );
                    handle(local, request).await
                }
            }
        })
        .await;
        Self {
            name,
            origin: tls_origin(&peer),
            state,
            _peer: peer,
        }
    }

    async fn service(&self, app: &App, owner: &User, kind: &str, path: &str) -> i64 {
        // Each peer checks a distinct login to catch credential mixups across accounts.
        let id =
            crate::dav_remote::register(app, owner, kind, &format!("{}{path}", self.origin)).await;
        let login = serde_json::to_vec(&json!({"username":self.name,"password":PASSWORD})).unwrap();
        let secret = fixture_secrets::seal(
            app.path(),
            owner.id.parse().unwrap(),
            &format!("account:{id}"),
            &login,
        )
        .unwrap();
        sqlx::query("UPDATE accounts SET username=?, secret=? WHERE id=?")
            .bind(self.name)
            .bind(secret)
            .bind(id)
            .execute(&app.db(Some(owner)).await)
            .await
            .unwrap();
        id
    }
}

struct Folder {
    id: i64,
    path: String,
}

impl Folder {
    async fn create(
        db: &SqlitePool,
        service: i64,
        peer: &TransferPeer,
        prefix: &str,
        name: &str,
    ) -> Self {
        let path = format!("/{prefix}/{name}/");
        let id = seed_collection(db, service, &format!("{}{path}", peer.origin), true).await;
        Self { id, path }
    }
    fn object(&self, source: &Source) -> String {
        format!("{}{}", self.path, source.filename)
    }
}

struct Source {
    id: i64,
    path: String,
    filename: String,
    raw: String,
}

impl Source {
    async fn seed(
        db: &SqlitePool,
        peer: &TransferPeer,
        folder: &Folder,
        name: &str,
        cards: bool,
    ) -> Self {
        let (raw, ext) = if cards {
            (CARD.replace("UID:person", &format!("UID:{name}")), "vcf")
        } else {
            (
                ORIGINAL.replace("UID:planning", &format!("UID:{name}")),
                "ics",
            )
        };
        let filename = format!("{name}.{ext}");
        let path = format!("{}{filename}", folder.path);
        peer.state.lock().unwrap().insert(&path, TAG, &raw);
        let cached = raw
            .replace("Original planning", "Cached title")
            .replace("X-UNKNOWN:preserved\r\n", "");
        let id = seed_object(
            db,
            folder.id,
            &format!("{}{path}", peer.origin),
            TAG,
            &cached,
        )
        .await;
        Self {
            id,
            path,
            filename,
            raw,
        }
    }
    fn args(&self, destination: i64, copy: bool) -> Value {
        json!({"id":self.id,"etag":TAG,"destinationId":destination,"copy":copy})
    }
}

fn calls(a: &TransferPeer, b: &TransferPeer) -> Vec<(&'static str, Call)> {
    let mut calls = Vec::new();
    for peer in [a, b] {
        calls.extend(
            peer.state
                .lock()
                .unwrap()
                .calls
                .iter()
                .cloned()
                .map(|call| (peer.name, call)),
        );
    }
    calls.sort_by_key(|(_, call)| call.ordinal);
    calls
}

async fn transfer(app: &App, token: &str, name: &str, args: Value) -> Value {
    let reply = tool(app, token, name, args).await;
    assert!(!reply.to_string().contains(PRIVATE));
    reply
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{reply}"))
        .clone()
}

#[tokio::test]
async fn mcp_dav_transfer_scopes_versions_checks_destination_and_reports_partial_outcomes() {
    let seq = Arc::default();
    let first = TransferPeer::start("first", Arc::clone(&seq), None).await;
    let second = TransferPeer::start("second", seq, Some(first.state.clone())).await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let cal = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let cards = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read", "contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.write", "contacts.write"]).await;
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    for (token, name, other, scope) in [
        (&cal, CAL, CARDS, "calendar.write"),
        (&cards, CARDS, CAL, "contacts.write"),
    ] {
        let tools = listing(&app, token).await;
        assert!(!tools.contains_key(other));
        assert!(!listing(&app, &reader).await.contains_key(name));
        let args = json!({"id":1,"etag":TAG,"destinationId":2,"copy":false});
        for (actor, tool_name) in [(&reader, name), (token, other)] {
            let denied = tool(&app, actor, tool_name, args.clone()).await;
            assert_eq!(denied["isError"], true);
            assert!(denied.to_string().contains("Reauthorize"));
        }
        let definition = &tools[name];
        assert_eq!(definition["_meta"]["postroom/scope"], scope);
        assert_eq!(
            definition["annotations"],
            json!({"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":true})
        );
        let parameters = &definition["inputSchema"];
        assert_eq!(parameters["additionalProperties"], false);
        assert_eq!(
            strings(&parameters["required"]),
            ["id", "etag", "destinationId", "copy"].into()
        );
        assert_eq!(parameters["properties"]["copy"]["type"], "boolean");
        assert_eq!(parameters["properties"]["etag"]["maxLength"], 512);
        let result = &definition["outputSchema"];
        assert!(
            strings(&result["required"])
                .is_superset(&["state", "destination", "sourceRemoval"].into())
        );
        let defs = &result["$defs"];
        assert_eq!(
            elements(&defs["DavTransferState"]["oneOf"])
                .iter()
                .flat_map(|variant| elements(&variant["enum"])
                    .iter()
                    .chain(variant.get("const")))
                .map(crate::support::string)
                .collect::<std::collections::BTreeSet<_>>(),
            ["complete", "rejected", "partial", "uncertain"].into()
        );
        let states = elements(&defs["DavSourceRemoval"]["oneOf"])
            .iter()
            .map(|item| item["properties"]["status"]["const"].as_str().unwrap())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            states,
            [
                "not-requested",
                "not-attempted",
                "removed",
                "rejected",
                "uncertain"
            ]
            .into()
        );
        let contract = elements(&schemas["ToolCallParams"]["oneOf"])
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            contract["properties"]["arguments"]["$ref"],
            "#/components/schemas/DavTransferRequest"
        );
    }
    assert!(
        elements(&schemas["ToolData"]["anyOf"])
            .contains(&json!({"$ref":"#/components/schemas/DavTransferResult"}))
    );
    let cal_a = first
        .service(&app, &owner, "caldav", "/calendars/local-service/")
        .await;
    let cal_b = second
        .service(&app, &owner, "caldav", "/calendars/remote-service/")
        .await;
    let card_a = first
        .service(&app, &owner, "carddav", "/contacts/local-service/")
        .await;
    let card_b = second
        .service(&app, &owner, "carddav", "/contacts/remote-service/")
        .await;
    let db = app.db(Some(&owner)).await;
    let cal_src = Folder::create(&db, cal_a, &first, "calendars", "source").await;
    let cal_local = Folder::create(&db, cal_a, &first, "calendars", "local").await;
    let cal_remote = Folder::create(&db, cal_b, &second, "calendars", "remote").await;
    let card_src = Folder::create(&db, card_a, &first, "contacts", "source").await;
    let card_local = Folder::create(&db, card_a, &first, "contacts", "local").await;
    let card_remote = Folder::create(&db, card_b, &second, "contacts", "remote").await;
    let event = Source::seed(&db, &first, &cal_src, "validate-event", false).await;
    let card = Source::seed(&db, &first, &card_src, "validate-card", true).await;
    let before = calls(&first, &second).len();
    for (token, name, args) in [
        (&cal, CAL, event.args(cal_src.id, false)),
        (&cal, CAL, event.args(card_local.id, false)),
        (&cal, CAL, card.args(cal_local.id, false)),
        (&cards, CARDS, event.args(card_local.id, false)),
        (&outsider, CAL, event.args(cal_local.id, false)),
        (&outsider, CARDS, card.args(card_local.id, false)),
        (
            &cal,
            CAL,
            changed(
                &event.args(cal_local.id, false),
                json!({"etag":"\"stale\""}),
            ),
        ),
        (
            &cal,
            CAL,
            changed(
                &event.args(cal_local.id, false),
                json!({"etag":"W/\"weak\""}),
            ),
        ),
        (
            &cal,
            CAL,
            changed(&event.args(cal_local.id, false), json!({"etag":"*"})),
        ),
        (&cal, CAL, event.args(9999, false)),
        (
            &cal,
            CAL,
            json!({"id":event.id,"etag":TAG,"destinationId":cal_local.id}),
        ),
        (
            &cal,
            CAL,
            changed(
                &event.args(cal_local.id, false),
                json!({"url":"https://localhost.invalid/"}),
            ),
        ),
    ] {
        invalid(&app, token, name, args).await;
    }
    assert_eq!(calls(&first, &second).len(), before);
    first
        .state
        .lock()
        .unwrap()
        .insert(&event.path, "\"changed\"", &event.raw);
    invalid(&app, &cal, CAL, event.args(cal_local.id, false)).await;
    let log = calls(&first, &second);
    assert_eq!(log.len(), before + 1);
    let last = &log[before].1;
    assert_eq!(
        (&*last.method, &*last.path, last.if_match.as_deref()),
        ("GET", event.path.as_str(), Some(TAG))
    );
    for (name, token, src, local, remote, is_card) in [
        (CAL, &cal, &cal_src, &cal_local, &cal_remote, false),
        (CARDS, &cards, &card_src, &card_local, &card_remote, true),
    ] {
        for (folder, peer, across) in [(local, &first, false), (remote, &second, true)] {
            for copy in [true, false] {
                let name_part = format!("{}-{}", peer.name, if copy { "copy" } else { "move" });
                let source = Source::seed(&db, &first, src, &name_part, is_card).await;
                let path = folder.object(&source);
                let normalized = across && copy;
                if normalized {
                    peer.state.lock().unwrap().mode = Mode::Folded;
                }
                let start = calls(&first, &second).len();
                let result = transfer(&app, token, name, source.args(folder.id, copy)).await;
                assert_eq!(result["state"], "complete");
                assert_eq!(result["acrossServices"], across);
                assert_eq!(
                    result["sourceRemoval"]["status"],
                    if copy { "not-requested" } else { "removed" }
                );
                assert_eq!(result["destination"]["status"], "confirmed");
                let (cid, tag, raw): (i64, String, String) =
                    sqlx::query_as("SELECT collection_id,etag,raw FROM items WHERE id=?")
                        .bind(result["destination"]["objectId"].as_i64().unwrap())
                        .fetch_one(&db)
                        .await
                        .unwrap();
                assert_eq!(cid, folder.id);
                let expected = if normalized {
                    source
                        .raw
                        .replace("\r\n", "\n")
                        .replace("Example", "Exa\n mple")
                } else {
                    source.raw
                };
                assert_eq!(raw, expected);
                assert_eq!(
                    peer.state.lock().unwrap().objects[&path],
                    (tag.clone(), expected)
                );
                let mut expected = vec![
                    ("first", "GET", source.path.as_str(), Some(TAG), None),
                    (peer.name, "PUT", path.as_str(), None, Some("*")),
                    (
                        peer.name,
                        "GET",
                        path.as_str(),
                        if normalized { None } else { Some(tag.as_str()) },
                        None,
                    ),
                ];
                if !copy {
                    expected.push(("first", "DELETE", source.path.as_str(), Some(TAG), None));
                }
                assert_eq!(
                    calls(&first, &second)[start..]
                        .iter()
                        .map(|(peer, c)| (
                            *peer,
                            &*c.method,
                            &*c.path,
                            c.if_match.as_deref(),
                            c.if_none_match.as_deref()
                        ))
                        .collect::<Vec<_>>(),
                    expected
                );
                assert_eq!(
                    first
                        .state
                        .lock()
                        .unwrap()
                        .objects
                        .contains_key(&source.path),
                    copy
                );
                peer.state.lock().unwrap().mode = Mode::Normal;
            }
        }
    }
    for case in [
        "occupied",
        "altered",
        "unreadable",
        "refused-delete",
        "source-updated",
        "lost-delete",
    ] {
        let is_card = case == "lost-delete";
        let (source, folder, name, token) = if is_card {
            (
                Source::seed(&db, &first, &card_src, case, true).await,
                &card_remote,
                CARDS,
                &cards,
            )
        } else {
            (
                Source::seed(&db, &first, &cal_src, case, false).await,
                &cal_remote,
                CAL,
                &cal,
            )
        };
        let path = folder.object(&source);
        match case {
            "occupied" => second
                .state
                .lock()
                .unwrap()
                .insert(&path, "\"old\"", ORIGINAL),
            "altered" => {
                second.state.lock().unwrap().rewrite = vec![("SUMMARY:Original", "SUMMARY:Changed")]
            }
            "unreadable" => second.state.lock().unwrap().fail_get = Some(path.clone()),
            "refused-delete" => {
                first.state.lock().unwrap().refuse_delete = Some(source.path.clone())
            }
            "lost-delete" => {
                first.state.lock().unwrap().disconnect_delete = Some(source.path.clone())
            }
            _ => {}
        }
        let start = calls(&first, &second).len();
        let reply = transfer(&app, token, name, source.args(folder.id, false)).await;
        let log = calls(&first, &second);
        let methods = log[start..]
            .iter()
            .map(|(_, call)| call.method.as_str())
            .collect::<Vec<_>>();
        match case {
            "occupied" => {
                assert_eq!(reply["state"], "rejected");
                assert_eq!(
                    reply["destination"],
                    json!({"status":"rejected","providerStatus":412})
                );
                assert_eq!(reply["sourceRemoval"], json!({"status":"not-attempted"}));
                assert_eq!(
                    second.state.lock().unwrap().objects[&path],
                    ("\"old\"".into(), ORIGINAL.into())
                );
                assert_eq!(methods, ["GET", "PUT"]);
            }
            "altered" | "unreadable" => {
                assert_eq!(reply["state"], "uncertain");
                assert_eq!(reply["destination"], json!({"status":"uncertain"}));
                assert_eq!(reply["sourceRemoval"], json!({"status":"not-attempted"}));
                assert_eq!(methods, ["GET", "PUT", "GET"]);
                assert_eq!(
                    sqlx::query_scalar::<_, i64>(
                        "SELECT count(*) FROM items WHERE collection_id=? AND url=?"
                    )
                    .bind(folder.id)
                    .bind(format!("{}{path}", second.origin))
                    .fetch_one(&db)
                    .await
                    .unwrap(),
                    0
                );
            }
            "refused-delete" | "source-updated" => {
                assert_eq!(reply["state"], "partial");
                assert_eq!(reply["destination"]["status"], "confirmed");
                assert_eq!(
                    reply["sourceRemoval"],
                    json!({"status":"rejected","providerStatus":if case=="refused-delete"{403}else{412}})
                );
                let last = &log.last().unwrap().1;
                assert_eq!(
                    (&*last.method, &*last.path, last.if_match.as_deref()),
                    ("DELETE", source.path.as_str(), Some(TAG))
                );
                if case == "source-updated" {
                    assert_eq!(
                        first.state.lock().unwrap().objects[&source.path].0,
                        "\"new-source-tag\""
                    );
                }
            }
            _ => {
                assert_eq!(reply["state"], "uncertain");
                assert_eq!(reply["destination"]["status"], "confirmed");
                assert_eq!(reply["sourceRemoval"], json!({"status":"uncertain"}));
                assert_eq!(
                    sqlx::query_scalar::<_, Option<String>>("SELECT etag FROM items WHERE id=?")
                        .bind(source.id)
                        .fetch_one(&db)
                        .await
                        .unwrap(),
                    None
                );
            }
        }
        assert_eq!(
            first
                .state
                .lock()
                .unwrap()
                .objects
                .contains_key(&source.path),
            !is_card
        );
        assert!(second.state.lock().unwrap().objects.contains_key(&path));
        second.state.lock().unwrap().rewrite.clear();
    }
}
