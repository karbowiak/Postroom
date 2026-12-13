use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    dav::BOOK,
    dav_remote::{changed, register, seed_collection, tls_origin},
    dav_writable::{Mode, Writable, writable},
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client},
    mcp_dav_reads::{data, invalid, listing},
    openapi::{elements, strings},
    support::{App, string},
};

const TAG: &str = "\"revision-1\"";
const EMAIL: &str = "shared@example.test";
const PHONE: &str = "+12 (345) 678-90123";
const GROUPS: &str = "contacts_groups";
const DUPLICATES: &str = "contacts_duplicates";
const PREVIEW: &str = "contacts_merge_preview";
const CHANGE: &str = "contacts_group_change";
const MERGE: &str = "contacts_merge";

fn vcard(uid: &str, name: &str, version: &str, properties: &[&str]) -> String {
    format!(
        "BEGIN:VCARD\r\nVERSION:{version}\r\nUID:{uid}\r\nFN:{name}\r\n{}\r\nEND:VCARD\r\n",
        properties.join("\r\n")
    )
}

async fn cached_book(db: &SqlitePool, book: i64, service: i64, kind: &str) {
    let base = format!("https://provider.invalid/{service}/");
    sqlx::query("INSERT INTO accounts(id,type,label,url,secret,sync_interval_seconds) VALUES(?,?,'Fixture',?,x'',600) ON CONFLICT(id) DO NOTHING")
        .bind(service).bind(kind).bind(&base).execute(db).await.unwrap();
    sqlx::query("INSERT INTO collections(id,account_id,kind,url,name,writable,generation) VALUES(?,?,?,?,?,1,0)")
        .bind(book).bind(service).bind(if kind == "caldav" { "calendar" } else { "address_book" }).bind(format!("{base}book-{book}/")).bind(format!("Book {book}")).execute(db).await.unwrap();
}

struct CachedCard<'a> {
    id: i64,
    book: i64,
    name: &'a str,
    tag: Option<&'a str>,
    emails: &'a [&'a str],
    phones: &'a [&'a str],
}

impl CachedCard<'_> {
    async fn save(&self, db: &SqlitePool, base: &str, raw: &str) {
        sqlx::query("INSERT INTO items(id,collection_id,url,etag,raw,summary,search_text,generation) VALUES(?,?,?,?,?,?,?,0)")
            .bind(self.id).bind(self.book).bind(format!("{base}{}.vcf",self.id)).bind(self.tag).bind(raw)
            .bind(json!({"title":self.name,"fields":{"kind":"contact","emails":self.emails,"phones":self.phones}}).to_string())
            .bind(self.name.to_lowercase()).execute(db).await.unwrap();
    }
}

#[tokio::test]
async fn mcp_contact_organization_matches_groups_duplicates_and_reviewed_versions() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    for user in [&owner, &other] {
        app.get("/api/contacts", Some(user), 200).await;
    }
    let db = app.db(Some(&owner)).await;
    let other_db = app.db(Some(&other)).await;
    for (book, svc, kind) in [(17, 7, "carddav"), (18, 8, "carddav"), (19, 9, "caldav")] {
        cached_book(&db, book, svc, kind).await;
    }
    cached_book(&other_db, 27, 7, "carddav").await;
    let p = vcard(
        "primary-uid",
        "Ada Primary",
        "3.0",
        &[
            "N:Primary;Ada;;;",
            &format!("EMAIL:{EMAIL}"),
            &format!("PostroomMerge1.TEL;TYPE=HOME:{PHONE}"),
            r"PostroomMerge1.X-ABLABEL:Primary\, phone",
            r"CATEGORIES:Friends\, family,Work\;lab,path\\team,Shared,Shared",
            "CATEGORIES:Shared",
            "X-UNEDITED-PROPERTY;X-FLAVOR=lossless:Preserve exactly",
            "PHOTO;VALUE=URI:https://untrusted.invalid/picture",
            "REV:20251001T000000Z",
        ],
    );
    let s = vcard(
        "source-uid",
        "Ada Alternative",
        "3.0",
        &[
            &format!("EMAIL:{}", EMAIL.to_uppercase()),
            "item1.EMAIL;TYPE=WORK:alt@example.test",
            r"ITEM1.X-ABLABEL:Other\, office",
            &format!("TEL:{PHONE}"),
            "BDAY:19900503",
            r"CATEGORIES:Shared,New\, group,Friends\, family",
            "PHOTO;VALUE=URI:https://untrusted.invalid/alternative",
        ],
    );
    let upper = format!("  {}  ", EMAIL.to_uppercase());
    for (store, id, book, raw, name, emails, phones, tag) in [
        (
            &db,
            101,
            17,
            p.clone(),
            "Ada Primary",
            &[EMAIL, EMAIL][..],
            &[PHONE, "000"][..],
            Some(TAG),
        ),
        (
            &db,
            102,
            17,
            s.clone(),
            "Ada Alternative",
            &[&*upper][..],
            &[PHONE, "000"][..],
            Some(TAG),
        ),
        (
            &db,
            103,
            18,
            vcard("third-uid", "Cross Book", "3.0", &["CATEGORIES:Cross only"]),
            "Cross Book",
            &[EMAIL][..],
            &[PHONE][..],
            Some(TAG),
        ),
        (
            &db,
            104,
            17,
            vcard("v4", "Four", "4.0", &[]),
            "Four",
            &[][..],
            &[][..],
            Some(TAG),
        ),
        (
            &db,
            105,
            17,
            vcard("unversioned", "Unversioned", "3.0", &[]),
            "Unversioned",
            &[][..],
            &[][..],
            None,
        ),
        (
            &db,
            106,
            19,
            vcard(
                "wrong-kind",
                "Wrong Kind",
                "3.0",
                &["CATEGORIES:Wrong kind"],
            ),
            "Wrong Kind",
            &[EMAIL][..],
            &[][..],
            Some(TAG),
        ),
        (
            &other_db,
            201,
            27,
            vcard(
                "other-uid",
                "Other Tenant",
                "3.0",
                &["CATEGORIES:Other tenant"],
            ),
            "Other Tenant",
            &[EMAIL][..],
            &[PHONE][..],
            Some(TAG),
        ),
    ] {
        CachedCard {
            id,
            book,
            name,
            tag,
            emails,
            phones,
        }
        .save(store, &format!("https://provider.invalid/{book}/"), &raw)
        .await;
    }
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["contacts.read"]).await;
    let other_reader = oauth_access(&app, &other, &client, &["contacts.read"]).await;
    let denied = oauth_access(&app, &owner, &client, &["calendar.read"]).await;
    let tools = listing(&app, &reader).await;
    let denied_tools = listing(&app, &denied).await;
    for name in [GROUPS, DUPLICATES, PREVIEW] {
        assert_eq!(tools[name]["_meta"]["postroom/scope"], "contacts.read");
        assert_eq!(tools[name]["annotations"]["readOnlyHint"], true);
        assert!(!denied_tools.contains_key(name));
        invalid(&app, &denied, name, json!({})).await;
    }
    let spec = app.get("/openapi.json", None, 200).await;
    for (name, required) in [(PREVIEW, true), (GROUPS, false)] {
        let v = elements(&spec["components"]["schemas"]["ToolCallParams"]["oneOf"])
            .iter()
            .find(|item| item["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(strings(&v["required"]).contains("arguments"), required);
    }
    let bounds = &tools[PREVIEW]["inputSchema"]["properties"]["sourceIds"];
    assert_eq!(bounds["minItems"], 1);
    assert_eq!(bounds["maxItems"], 20);
    let groups = data(&app, &reader, GROUPS, json!({"addressBookId":17})).await;
    assert_eq!(groups["truncated"], false);
    assert_eq!(groups["scannedContacts"], 4);
    let counts = elements(&groups["groups"])
        .iter()
        .map(|g| (string(&g["name"]), g["count"].as_i64().unwrap()))
        .collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(
        counts,
        [
            ("Friends, family", 2),
            ("New, group", 1),
            ("Shared", 2),
            ("Work;lab", 1),
            (r"path\team", 1)
        ]
        .into()
    );
    let across = data(&app, &reader, GROUPS, json!({})).await;
    assert_eq!(across["scannedContacts"], 5);
    assert!(
        elements(&across["groups"])
            .iter()
            .any(|g| g["name"] == "Cross only")
    );
    assert_eq!(
        data(&app, &other_reader, GROUPS, json!({})).await["groups"],
        json!([{"name":"Other tenant","count":1}])
    );
    for id in [19, 27] {
        invalid(&app, &reader, GROUPS, json!({"addressBookId":id})).await;
    }
    invalid(&app, &other_reader, DUPLICATES, json!({"addressBookId":17})).await;
    let request = json!({"addressBookId":17,"limit":1});
    let first = data(&app, &reader, DUPLICATES, request.clone()).await;
    let second = data(
        &app,
        &reader,
        DUPLICATES,
        changed(&request, json!({"offset":first["nextOffset"]})),
    )
    .await;
    assert_eq!(first["nextOffset"], 1);
    assert!(second["nextOffset"].is_null());
    assert_eq!(first, data(&app, &reader, DUPLICATES, request).await);
    for (page, key) in [
        (first, format!("email:{EMAIL}")),
        (second, "phone:1234567890123".into()),
    ] {
        assert_eq!(page["total"], 2);
        let group = &page["groups"][0];
        assert_eq!(group["match"], key);
        assert_eq!(group["contactCount"], 2);
        assert_eq!(
            elements(&group["contacts"])
                .iter()
                .map(|c| c["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            [101, 102]
        );
    }
    let across = data(&app, &reader, DUPLICATES, json!({})).await;
    assert_eq!(
        elements(&across["groups"][0]["contacts"])
            .iter()
            .map(|c| c["addressBookId"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [17, 17, 18]
    );
    assert_eq!(
        data(&app, &other_reader, DUPLICATES, json!({})).await["groups"],
        json!([])
    );
    let request = json!({"targetId":101,"sourceIds":[102],"addressBookId":17});
    let plan = data(&app, &reader, PREVIEW, request.clone()).await;
    assert_eq!(plan, data(&app, &reader, PREVIEW, request.clone()).await);
    let hash = string(&plan["planHash"]);
    assert_eq!(hash.len(), 64);
    assert!(
        hash.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    );
    assert_eq!(
        plan["versions"],
        json!([{"id":101,"addressBookId":17,"etag":TAG},{"id":102,"addressBookId":17,"etag":TAG}])
    );
    assert_eq!(
        plan["conflicts"],
        json!([
            {"sourceId":102,"property":"fn","retained":"Ada Primary","alternative":"Ada Alternative"},
            {"sourceId":102,"property":"photo","retained":"(retained photo)","alternative":"(source photo)"},
        ])
    );
    let raw = string(&plan["data"]).replace("\r\n ", "");
    for expected in [
        "UID:primary-uid",
        "X-UNEDITED-PROPERTY;X-FLAVOR=lossless:Preserve exactly",
        "REV:20251001T000000Z",
        "BDAY:19900503",
        r"CATEGORIES:New\, group",
        r"CATEGORIES:Friends\, family,Work\;lab,path\\team",
        "PostroomMerge1.TEL",
        r"PostroomMerge1.X-ABLABEL:Primary\, phone",
        "postroommerge2.EMAIL;TYPE=WORK:alt@example.test",
        r"postroommerge2.X-ABLABEL:Other\, office",
    ] {
        assert!(raw.contains(expected), "{raw} lacks {expected}");
    }
    assert!(!raw.contains("UID:source-uid"));
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT raw FROM items WHERE id IN (101,102) ORDER BY id")
            .fetch_all(&db)
            .await
            .unwrap(),
        [p, s]
    );
    for sources in [
        json!([101]),
        json!([102, 102]),
        json!([103]),
        json!([104]),
        json!([105]),
        json!([106]),
        json!([201]),
    ] {
        invalid(
            &app,
            &reader,
            PREVIEW,
            changed(&request, json!({"sourceIds":sources})),
        )
        .await;
    }
    invalid(&app, &other_reader, PREVIEW, request.clone()).await;
    assert_eq!(
        data(
            &app,
            &reader,
            PREVIEW,
            json!({"targetId":101,"sourceIds":[103]})
        )
        .await["versions"][1]["addressBookId"],
        18
    );
    let mut previous = plan;
    for sql in [
        "UPDATE items SET etag='\"revision-2\"' WHERE id=102",
        "UPDATE items SET generation=3 WHERE id=102",
        "UPDATE items SET raw=replace(raw,'source-uid','edited-source-uid') WHERE id=102",
    ] {
        sqlx::query(sql).execute(&db).await.unwrap();
        let refreshed = data(&app, &reader, PREVIEW, request.clone()).await;
        assert_eq!(refreshed["data"], previous["data"]);
        assert_ne!(refreshed["planHash"], previous["planHash"]);
        previous = refreshed;
    }
    cached_book(&db, 28, 8, "carddav").await;
    sqlx::query(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<10001)
        INSERT INTO items(id,collection_id,url,etag,raw,summary,search_text,generation)
        SELECT i+1000,28,'https://provider.invalid/bulk/'||i,?,?,?,'synthetic',0 FROM seq",
    )
    .bind(TAG)
    .bind(vcard("fixture", "Synthetic", "3.0", &[]))
    .bind(
        json!({"title":"Synthetic","fields":{"kind":"contact","emails":[EMAIL],"phones":[]}})
            .to_string(),
    )
    .execute(&db)
    .await
    .unwrap();
    let bounded = data(
        &app,
        &reader,
        DUPLICATES,
        json!({"addressBookId":28,"limit":1}),
    )
    .await;
    assert_eq!(bounded["truncated"], true);
    assert_eq!(bounded["scannedContacts"], 10_000);
    assert_eq!(bounded["groups"][0]["contactCount"], 10_000);
    assert_eq!(
        elements(&bounded["groups"][0]["contacts"])
            .iter()
            .map(|c| c["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        (1001..1051).collect::<Vec<_>>()
    );
}

struct ContactPeer {
    book: i64,
    base: String,
    state: Arc<Mutex<Writable>>,
    _peer: crate::provider::Peer,
}

impl ContactPeer {
    async fn start(
        app: &App,
        owner: &crate::support::User,
        sequence: &Arc<std::sync::atomic::AtomicUsize>,
    ) -> Self {
        let state = Arc::new(Mutex::new(Writable::default()));
        state.lock().unwrap().sequence = sequence.clone();
        let peer = writable(&state, true).await;
        let base = format!("{}{BOOK}", tls_origin(&peer));
        let service = register(app, owner, "carddav", &base).await;
        let db = app.db(Some(owner)).await;
        let book = seed_collection(&db, service, &base, true).await;
        Self {
            book,
            base,
            state,
            _peer: peer,
        }
    }

    async fn seed(
        &self,
        db: &SqlitePool,
        id: i64,
        name: &str,
        props: &[&str],
        tag: &str,
    ) -> String {
        let raw = vcard(&format!("fixture-{id}"), name, "3.0", props);
        let path = format!("{BOOK}{id}.vcf");
        self.state.lock().unwrap().insert(&path, tag, &raw);
        CachedCard {
            id,
            book: self.book,
            name,
            tag: Some(tag),
            emails: &[],
            phones: &[],
        }
        .save(db, &self.base, &raw)
        .await;
        path
    }

    fn sorted_calls(first: &Self, second: &Self) -> Vec<crate::dav_writable::Call> {
        let mut calls = first.state.lock().unwrap().calls.clone();
        calls.extend(second.state.lock().unwrap().calls.clone());
        calls.sort_by_key(|call| call.ordinal);
        calls
    }
}

async fn merge_plan(app: &App, reader: &str, target: i64, sources: &[i64]) -> Value {
    let args = json!({"targetId":target,"sourceIds":sources});
    let preview = data(app, reader, PREVIEW, args.clone()).await;
    changed(&args, json!({"planHash":preview["planHash"]}))
}

async fn cached_tag(db: &SqlitePool, id: i64) -> Option<String> {
    sqlx::query_scalar("SELECT etag FROM items WHERE id=?")
        .bind(id)
        .fetch_one(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn mcp_contact_groups_and_merge_confirm_cross_provider_writes_and_failures() {
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let sequence = Arc::default();
    let first = ContactPeer::start(&app, &owner, &sequence).await;
    let second = ContactPeer::start(&app, &owner, &sequence).await;
    let db = app.db(Some(&owner)).await;
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["contacts.read"]).await;
    let writer = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let outsider = oauth_access(&app, &other, &client, &["contacts.write"]).await;
    let tools = listing(&app, &writer).await;
    let read_tools = listing(&app, &reader).await;
    for name in [CHANGE, MERGE] {
        assert!(!read_tools.contains_key(name));
        assert_eq!(tools[name]["_meta"]["postroom/scope"], "contacts.write");
        assert_eq!(tools[name]["annotations"]["readOnlyHint"], false);
        invalid(&app, &reader, name, json!({})).await;
    }
    assert_eq!(tools[MERGE]["annotations"]["idempotentHint"], false);
    let target = first
        .seed(
            &db,
            101,
            "Primary",
            &[
                r"CATEGORIES:Keep\, team",
                "item1.EMAIL:fixture@example.test",
                r"item1.X-ABLABEL:Test\, label",
                "X-OPAQUE;X-KEEP=original:payload",
                "REV:20251001T000000Z",
            ],
            TAG,
        )
        .await;
    first.seed(&db, 102, "Weak", &[], "W/\"weak\"").await;
    let stale = second.seed(&db, 103, "Stale", &[], TAG).await;
    second.state.lock().unwrap().insert(
        &stale,
        "\"newer\"",
        &vcard("fixture-103", "Changed", "3.0", &[]),
    );
    let group = r"Work, lab; path\team";
    let args = json!({"action":"add","group":group,"contacts":[{"id":101,"etag":TAG}]});
    let before = ContactPeer::sorted_calls(&first, &second).len();
    let denied = data(&app, &outsider, CHANGE, args.clone()).await;
    assert_eq!(denied["updatedIds"], json!([]));
    assert_eq!(denied["failures"][0]["status"], "unavailable");
    assert_eq!(ContactPeer::sorted_calls(&first, &second).len(), before);
    invalid(
        &app,
        &writer,
        CHANGE,
        changed(
            &args,
            json!({"contacts":[args["contacts"][0],args["contacts"][0]]}),
        ),
    )
    .await;
    let result=data(&app,&writer,CHANGE,changed(&args,json!({"contacts":[{"id":101,"etag":TAG},{"id":102,"etag":"W/\"weak\""},{"id":103,"etag":TAG},{"id":104,"etag":TAG}]}))).await;
    assert_eq!(result["updatedIds"], json!([101]));
    let failures = |result: &Value| {
        elements(&result["failures"])
            .iter()
            .map(|f| (f["id"].as_i64().unwrap(), string(&f["status"]).to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        failures(&result),
        [
            (102, "invalid-version".into()),
            (103, "stale".into()),
            (104, "unavailable".into())
        ]
    );
    let (tag, raw) = first.state.lock().unwrap().objects[&target].clone();
    let escaped = r"CATEGORIES:Work\, lab\; path\\team";
    for expected in [
        escaped,
        r"CATEGORIES:Keep\, team",
        r"item1.X-ABLABEL:Test\, label",
        "X-OPAQUE;X-KEEP=original:payload",
        "REV:20251001T000000Z",
    ] {
        assert!(raw.contains(expected), "{raw}");
    }
    let current = json!([{"id":101,"etag":tag}]);
    assert_eq!(
        data(
            &app,
            &writer,
            CHANGE,
            json!({"action":"add","group":group.to_lowercase(),"contacts":current})
        )
        .await,
        json!({"updatedIds":[],"unchangedIds":[101],"failures":[]})
    );
    assert_eq!(
        data(
            &app,
            &writer,
            CHANGE,
            json!({"action":"remove","group":group.to_uppercase(),"contacts":current})
        )
        .await["updatedIds"],
        json!([101])
    );
    assert_eq!(
        first.state.lock().unwrap().objects[&target].1,
        raw.replace(&format!("{escaped}\r\n"), "")
    );
    let lost = first
        .seed(
            &db,
            105,
            "Lost acknowledgment",
            &[r"CATEGORIES:Keep\, team"],
            TAG,
        )
        .await;
    first.state.lock().unwrap().mode = Mode::LoseAck;
    let lost_args = changed(&args, json!({"contacts":[{"id":105,"etag":TAG}]}));
    let result = data(&app, &writer, CHANGE, lost_args.clone()).await;
    assert_eq!(result["failures"][0]["status"], "uncertain");
    assert_eq!(result["updatedIds"], json!([]));
    assert_eq!(cached_tag(&db, 105).await, None);
    assert_eq!(
        data(&app, &writer, CHANGE, lost_args).await["failures"][0]["status"],
        "stale"
    );
    {
        let mut fixture = first.state.lock().unwrap();
        assert_eq!(fixture.count("PUT", &lost), 1);
        fixture.mode = Mode::Normal;
    }

    let target = first
        .seed(&db, 111, "Target", &["X-KEEP:original"], TAG)
        .await;
    let source = second
        .seed(&db, 112, "Alternative", &["NOTE:Source detail"], TAG)
        .await;
    let plan = merge_plan(&app, &reader, 111, &[112]).await;
    let before = ContactPeer::sorted_calls(&first, &second).len();
    invalid(
        &app,
        &writer,
        MERGE,
        changed(&plan, json!({"deleteSources":true})),
    )
    .await;
    invalid(
        &app,
        &writer,
        MERGE,
        changed(&plan, json!({"planHash":"0".repeat(64)})),
    )
    .await;
    invalid(&app, &outsider, MERGE, plan.clone()).await;
    assert_eq!(ContactPeer::sorted_calls(&first, &second).len(), before);
    second.state.lock().unwrap().insert(
        &source,
        "\"remote-new\"",
        &vcard("fixture-112", "Changed", "3.0", &[]),
    );
    let unavailable = data(&app, &writer, MERGE, plan.clone()).await;
    assert_eq!(unavailable["state"], "failed");
    assert_eq!(unavailable["retainedSourceIds"], json!([112]));
    assert_eq!(failures(&unavailable), [(112, "stale".into())]);
    assert!(
        ContactPeer::sorted_calls(&first, &second)[before..]
            .iter()
            .all(|c| c.method == "GET")
    );
    second.state.lock().unwrap().insert(
        &source,
        TAG,
        &vcard("fixture-112", "Alternative", "3.0", &["NOTE:Source detail"]),
    );
    let merged = data(&app, &writer, MERGE, plan.clone()).await;
    assert_eq!(merged["state"], "merged");
    assert_eq!(merged["retainedSourceIds"], json!([112]));
    assert_eq!(merged["deletedIds"], json!([]));
    assert!(string(&merged["target"]["raw"]).contains("UID:fixture-111\r\nFN:Target"));
    assert!(
        first.state.lock().unwrap().objects[&target]
            .1
            .contains("NOTE:Source detail")
    );
    assert!(second.state.lock().unwrap().objects.contains_key(&source));
    invalid(&app, &writer, MERGE, plan).await;

    let target = first
        .seed(&db, 121, "Same", &["X-PRIMARY:retained"], TAG)
        .await;
    let deleted = second
        .seed(
            &db,
            122,
            "Same",
            &[
                "NOTE:First source",
                "item1.EMAIL:other@example.test",
                "item1.X-ABLABEL:Colleague",
            ],
            TAG,
        )
        .await;
    let retained = second
        .seed(&db, 123, "Same", &["CATEGORIES:Colleagues"], TAG)
        .await;
    let unknown = second
        .seed(&db, 124, "Same", &["NOTE:Third source"], TAG)
        .await;
    {
        let mut fixture = second.state.lock().unwrap();
        fixture.refuse_delete = Some(retained.clone());
        fixture.disconnect_delete = Some(unknown.clone());
    }
    let before = ContactPeer::sorted_calls(&first, &second).len();
    let partial = data(
        &app,
        &writer,
        MERGE,
        changed(
            &merge_plan(&app, &reader, 121, &[122, 123, 124]).await,
            json!({"deleteSources":true}),
        ),
    )
    .await;
    assert_eq!(partial["state"], "partial");
    assert_eq!(partial["deletedIds"], json!([122]));
    assert_eq!(partial["retainedSourceIds"], json!([123]));
    assert_eq!(partial["uncertainSourceIds"], json!([124]));
    assert_eq!(
        failures(&partial),
        [(123, "rejected".into()), (124, "uncertain".into())]
    );
    {
        let fixture = second.state.lock().unwrap();
        assert!(!fixture.objects.contains_key(&deleted));
        assert!(fixture.objects.contains_key(&retained));
        assert!(!fixture.objects.contains_key(&unknown));
    }
    assert_eq!(cached_tag(&db, 124).await, None);
    let raw = string(&partial["target"]["raw"]).replace("\r\n ", "");
    for expected in [
        "X-PRIMARY:retained",
        "NOTE:Third source",
        "postroommerge1.EMAIL:other@example.test",
        "postroommerge1.X-ABLABEL:Colleague",
    ] {
        assert!(raw.contains(expected), "{raw}");
    }
    let calls = ContactPeer::sorted_calls(&first, &second);
    let calls = &calls[before..];
    let write = calls
        .iter()
        .position(|c| c.method == "PUT" && c.path == target)
        .unwrap();
    let delete = calls
        .iter()
        .position(|c| c.method == "DELETE" && c.path == deleted)
        .unwrap();
    assert!(
        calls[write + 1..delete]
            .iter()
            .any(|c| c.method == "GET" && c.path == target)
    );
    for (target_id, source_id) in [(131, 132), (141, 142)] {
        let target = first.seed(&db, target_id, "Same", &[], TAG).await;
        let source = second
            .seed(&db, source_id, "Same", &["NOTE:Must be present"], TAG)
            .await;
        let release = Arc::new(tokio::sync::Notify::new());
        if target_id == 131 {
            first.state.lock().unwrap().strip_note = Some(target.clone());
        } else {
            first.state.lock().unwrap().hold_put = Some((target.clone(), release.clone()));
        }
        let plan = changed(
            &merge_plan(&app, &reader, target_id, &[source_id]).await,
            json!({"deleteSources":true}),
        );
        let before = ContactPeer::sorted_calls(&first, &second).len();
        let result = data(&app, &writer, MERGE, plan.clone()).await;
        release.notify_one();
        assert_eq!(result["state"], "uncertain");
        assert_eq!(result["retainedSourceIds"], json!([source_id]));
        assert!(second.state.lock().unwrap().objects.contains_key(&source));
        assert_eq!(cached_tag(&db, target_id).await, None);
        invalid(&app, &writer, MERGE, plan).await;
        let calls = ContactPeer::sorted_calls(&first, &second);
        assert_eq!(
            calls[before..]
                .iter()
                .filter(|c| c.method != "GET")
                .map(|c| (&*c.method, &*c.path))
                .collect::<Vec<_>>(),
            [("PUT", target.as_str())]
        );
        if target_id == 141 {
            assert!(
                first.state.lock().unwrap().objects[&target]
                    .1
                    .contains("NOTE:Must be present")
            );
        }
    }
}
