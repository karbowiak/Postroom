use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::{
    dav::{BOOK, CALENDAR, CARD, ORIGINAL},
    dav_remote::{register, seed_collection, seed_object, tls_origin},
    dav_writable::{Mode, PRIVATE, Writable, writable},
    imap_http::provider_env,
    mcp::{oauth_access, oauth_client, tool},
    mcp_dav_reads::{invalid, listing},
    openapi::{elements, strings},
    support::App,
};

const CAL_PUT: &str = "calendar_object_put";
const CARD_PUT: &str = "contacts_object_put";

async fn put(app: &App, token: &str, name: &str, target: Value, raw: &str) -> Value {
    let reply = tool(app, token, name, json!({"target":target,"data":raw})).await;
    assert!(!reply.to_string().contains(PRIVATE));
    reply
}

async fn saved(app: &App, token: &str, name: &str, target: Value, raw: &str) -> Value {
    let reply = put(app, token, name, target, raw).await;
    reply
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{reply}"))
        .clone()
}

fn create(cid: i64) -> Value {
    json!({"operation":"create","collectionId":cid})
}
fn replace(id: &Value, tag: &Value) -> Value {
    json!({"operation":"replace","id":id,"etag":tag})
}

#[tokio::test]
async fn mcp_dav_object_put_validates_documents_and_classifies_provider_outcomes() {
    let state = Arc::new(Mutex::new(Writable::default()));
    let peer = writable(&state, true).await;
    let base = tls_origin(&peer);
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let client = oauth_client(&app).await;
    let cal = oauth_access(&app, &owner, &client, &["calendar.write"]).await;
    let cards = oauth_access(&app, &owner, &client, &["contacts.write"]).await;
    let reader = oauth_access(&app, &owner, &client, &["calendar.read", "contacts.read"]).await;
    let outsider = oauth_access(&app, &other, &client, &["calendar.write", "contacts.write"]).await;
    let cal_svc = register(&app, &owner, "caldav", &format!("{base}{CALENDAR}")).await;
    let card_svc = register(&app, &owner, "carddav", &format!("{base}{BOOK}")).await;
    let db = app.db(Some(&owner)).await;
    let cal_id = seed_collection(&db, cal_svc, &format!("{base}{CALENDAR}"), true).await;
    let card_id = seed_collection(&db, card_svc, &format!("{base}{BOOK}"), true).await;
    let read_only = seed_collection(&db, cal_svc, &format!("{base}/readonly/"), false).await;
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    for (token, name, opposite, scope) in [
        (&cal, CAL_PUT, CARD_PUT, "calendar.write"),
        (&cards, CARD_PUT, CAL_PUT, "contacts.write"),
    ] {
        let defs = listing(&app, token).await;
        assert!(!defs.contains_key(opposite));
        assert!(!listing(&app, &reader).await.contains_key(name));
        for (denied, tool_name) in [(&reader, name), (token, opposite)] {
            let error = put(&app, denied, tool_name, create(1), ORIGINAL).await;
            assert_eq!(error["isError"], true);
            assert!(error.to_string().contains("Reauthorize"));
        }
        let def = &defs[name];
        assert_eq!(def["_meta"]["postroom/scope"], scope);
        assert_eq!(
            def["annotations"],
            json!({"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":true})
        );
        let schema = &def["inputSchema"];
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(strings(&schema["required"]), ["target", "data"].into());
        assert_eq!(schema["properties"]["data"]["maxLength"], 1_048_576);
        let variants = elements(&schema["$defs"]["DavObjectPutTarget"]["oneOf"]);
        let find = |kind| {
            variants
                .iter()
                .find(|v| v["properties"]["operation"]["const"] == kind)
                .unwrap()
        };
        assert_eq!(
            strings(&find("create")["required"]),
            ["operation", "collectionId"].into()
        );
        assert_eq!(
            strings(&find("replace")["required"]),
            ["operation", "id", "etag"].into()
        );
        assert_eq!(find("create")["maxProperties"], 2);
        assert_eq!(find("replace")["maxProperties"], 4);
        assert_eq!(find("replace")["properties"]["lease"]["maxLength"], 768);
        let states = elements(&def["outputSchema"]["oneOf"])
            .iter()
            .map(|v| v["properties"]["state"]["const"].as_str().unwrap())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(states, ["confirmed", "rejected", "uncertain"].into());
        let variant = elements(&schemas["ToolCallParams"]["oneOf"])
            .iter()
            .find(|v| v["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert_eq!(
            variant["properties"]["arguments"]["$ref"],
            "#/components/schemas/DavObjectPutRequest"
        );
    }
    assert!(
        elements(&schemas["ToolData"]["anyOf"])
            .contains(&json!({"$ref":"#/components/schemas/DavObjectPutResult"}))
    );
    let cal_path = format!("{CALENDAR}outcome.ics");
    let card_path = format!("{BOOK}outcome.vcf");
    let cal_raw = ORIGINAL
        .replace("UID:planning", "UID:outcome")
        .replace("END:VEVENT", "X-UNKNOWN:preserved\r\nEND:VEVENT");
    let card_raw = CARD.replace("UID:person", "UID:outcome");
    let tag = json!("\"base\"");
    let cal_obj = json!(
        seed_object(
            &db,
            cal_id,
            &format!("{base}{cal_path}"),
            tag.as_str().unwrap(),
            &cal_raw
        )
        .await
    );
    let card_obj = json!(
        seed_object(
            &db,
            card_id,
            &format!("{base}{card_path}"),
            tag.as_str().unwrap(),
            &card_raw
        )
        .await
    );
    let before = state.lock().unwrap().calls.len();
    for (token, name, target, raw) in [
        (&outsider, CAL_PUT, create(cal_id), ORIGINAL),
        (&outsider, CARD_PUT, create(card_id), CARD),
        (
            &outsider,
            CAL_PUT,
            replace(&cal_obj, &tag),
            cal_raw.as_str(),
        ),
        (
            &outsider,
            CARD_PUT,
            replace(&card_obj, &tag),
            card_raw.as_str(),
        ),
        (&cal, CAL_PUT, create(card_id), ORIGINAL),
        (&cards, CARD_PUT, create(cal_id), CARD),
        (&cal, CAL_PUT, replace(&card_obj, &tag), ORIGINAL),
        (&cards, CARD_PUT, replace(&cal_obj, &tag), CARD),
        (&cal, CAL_PUT, create(read_only), ORIGINAL),
        (
            &cal,
            CAL_PUT,
            json!({"operation":"create","collectionId":cal_id,"etag":"invalid"}),
            ORIGINAL,
        ),
        (
            &cards,
            CARD_PUT,
            json!({"operation":"replace","id":card_obj,"etag":tag,"collectionId":card_id}),
            CARD,
        ),
        (
            &cal,
            CAL_PUT,
            replace(&cal_obj, &json!("W/\"weak\"")),
            &cal_raw,
        ),
        (&cards, CARD_PUT, replace(&card_obj, &json!("*")), &card_raw),
        (
            &cards,
            CARD_PUT,
            json!({"operation":"update","id":card_obj}),
            &card_raw,
        ),
    ] {
        assert_eq!(put(&app, token, name, target, raw).await["isError"], true);
    }
    for raw in [
        String::new(),
        CARD.into(),
        ORIGINAL[..ORIGINAL.len() - 20].into(),
        ORIGINAL.replace("VERSION:2.0", "VERSION:1.0"),
        ORIGINAL.replace("UID:planning\r\n", ""),
        ORIGINAL.replace("UID:planning", "UID:other\r\nUID:planning"),
        ORIGINAL.replace("VEVENT", "VFREEBUSY"),
        ORIGINAL.replace(
            "END:VCALENDAR",
            "BEGIN:X-ARBITRARY\r\nEND:X-ARBITRARY\r\nEND:VCALENDAR",
        ),
        ORIGINAL.replace(
            "END:VCALENDAR",
            ORIGINAL.split_once("VERSION:2.0\r\n").unwrap().1,
        ),
        ORIGINAL.replace("BEGIN:VEVENT", "MeThOd:REQUEST\r\nBEGIN:VEVENT"),
        ORIGINAL.replace("BEGIN:VEVENT", "MET\r\n HOD:CANCEL\r\nBEGIN:VEVENT"),
        ORIGINAL.replace(
            "SUMMARY:",
            "ATTENDEE;SCHEDULE-FORCE-SEND=REQUEST:mailto:test@example.test\r\nSUMMARY:",
        ),
        ORIGINAL.replace(
            "END:VEVENT",
            "BEGIN:VALARM\r\nACTION:EMAIL\r\nEND:VALARM\r\nEND:VEVENT",
        ),
    ] {
        assert_eq!(
            put(&app, &cal, CAL_PUT, create(cal_id), &raw).await["isError"],
            true
        );
    }
    for raw in [
        ORIGINAL.into(),
        CARD.repeat(2),
        CARD.replace("VERSION:4.0", "VERSION:2.1"),
        CARD.replace("FN:Åse Example\r\n", ""),
        CARD.replace("preserved", "preserved\rInjected"),
        CARD.replace("preserved", &"å".repeat(512 * 1024)),
    ] {
        assert_eq!(
            put(&app, &cards, CARD_PUT, create(card_id), &raw).await["isError"],
            true
        );
    }
    invalid(
        &app,
        &cards,
        CARD_PUT,
        json!({"target":create(card_id),"data":CARD,"url":"https://example.test/"}),
    )
    .await;
    assert_eq!(
        saved(
            &app,
            &cal,
            CAL_PUT,
            replace(&cal_obj, &json!("\"wrong\"")),
            &cal_raw
        )
        .await,
        json!({"state":"rejected","reason":"stale","providerStatus":null})
    );
    assert_eq!(state.lock().unwrap().calls.len(), before);
    let calendar_document = ORIGINAL
        .replace("BEGIN:VEVENT", concat!(
            "PRODID:-//Synthetic//EN\r\nBEGIN:VTIMEZONE\r\nTZID:Etc/UTC\r\nBEGIN:STANDARD\r\n",
            "DTSTART:19700101T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\n",
            "END:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT",
        ))
        .replace("DTSTART;VALUE=DATE:20261207", "DTSTART;TZID=Etc/UTC:20261207T090000")
        .replace("DTEND;VALUE=DATE:20261208", "DTEND;TZID=Etc/UTC:20261207T100000")
        .replace("END:VEVENT", concat!(
            "RRULE:FREQ=DAILY;COUNT=2\r\nATTENDEE:mailto:attendee@example.test\r\n",
            "X-UNKNOWN:preserved\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\n",
            "TRIGGER:-PT15M\r\nDESCRIPTION:Custom alarm\r\nEND:VALARM\r\nEND:VEVENT",
        ))
        .replace("END:VCALENDAR", concat!(
            "BEGIN:VEVENT\r\nUID:planning\r\nRECURRENCE-ID;TZID=Etc/UTC:20261208T090000\r\n",
            "DTSTART;TZID=Etc/UTC:20261208T093000\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR",
        ));
    for (token, name, cid, folder, ext, raw) in [
        (&cal, CAL_PUT, cal_id, CALENDAR, ".ics", calendar_document),
        (
            &cards,
            CARD_PUT,
            card_id,
            BOOK,
            ".vcf",
            CARD.replace(
                "END:VCARD",
                "item1.URL;TYPE=home:https://example.test\r\nEND:VCARD",
            ),
        ),
        (
            &cards,
            CARD_PUT,
            card_id,
            BOOK,
            ".vcf",
            CARD.replace("VERSION:4.0", "VERSION:3.0"),
        ),
    ] {
        let start = state.lock().unwrap().calls.len();
        let created = saved(&app, token, name, create(cid), &raw).await;
        assert_eq!(created["state"], "confirmed");
        let (url, actual): (String, String) =
            sqlx::query_as("SELECT url,raw FROM items WHERE id=?")
                .bind(created["id"].as_i64().unwrap())
                .fetch_one(&db)
                .await
                .unwrap();
        let path = url.strip_prefix(&base).unwrap();
        uuid::Uuid::parse_str(
            path.strip_prefix(folder)
                .unwrap()
                .strip_suffix(ext)
                .unwrap(),
        )
        .unwrap();
        {
            let fixture = state.lock().unwrap();
            let [put, get] = &fixture.calls[start..] else {
                panic!("{:?}", &fixture.calls[start..]);
            };
            assert_eq!(
                (
                    &*put.method,
                    &*put.path,
                    put.if_match.as_deref(),
                    put.if_none_match.as_deref()
                ),
                ("PUT", path, None, Some("*"))
            );
            assert_eq!(
                (
                    &*get.method,
                    &*get.path,
                    get.if_match.as_deref(),
                    get.if_none_match.as_deref()
                ),
                ("GET", path, created["etag"].as_str(), None)
            );
            assert_eq!(fixture.objects[path].1, raw);
        }
        assert_eq!(actual, raw);
        state.lock().unwrap().mode = Mode::Folded;
        let start = state.lock().unwrap().calls.len();
        assert_eq!(
            saved(
                &app,
                token,
                name,
                replace(&created["id"], &created["etag"]),
                &raw.replace("preserved", "edited")
            )
            .await,
            created
        );
        let stored: String = sqlx::query_scalar("SELECT raw FROM items WHERE id=?")
            .bind(created["id"].as_i64().unwrap())
            .fetch_one(&db)
            .await
            .unwrap();
        let mut fixture = state.lock().unwrap();
        let calls = &fixture.calls[start..];
        assert_eq!(
            calls
                .iter()
                .map(|c| (&*c.method, c.if_match.as_deref()))
                .collect::<Vec<_>>(),
            [
                ("GET", created["etag"].as_str()),
                ("PUT", created["etag"].as_str()),
                ("GET", None)
            ]
        );
        assert_eq!(stored, fixture.objects[path].1);
        fixture.mode = Mode::Normal;
    }
    for component in ["VTODO", "VJOURNAL"] {
        let raw = ORIGINAL
            .replace("VEVENT", component)
            .replace("UID:planning", &format!("UID:{component}"));
        assert_eq!(
            saved(&app, &cal, CAL_PUT, create(cal_id), &raw).await["state"],
            "confirmed"
        );
    }
    assert_eq!(
        saved(
            &app,
            &cards,
            CARD_PUT,
            create(card_id),
            &CARD.replace("preserved", &"x".repeat(70 * 1024))
        )
        .await["state"],
        "confirmed"
    );
    for (token, name, cid, path, obj, raw) in [
        (&cal, CAL_PUT, cal_id, &cal_path, &cal_obj, &cal_raw),
        (&cards, CARD_PUT, card_id, &card_path, &card_obj, &card_raw),
    ] {
        for (mode, write_code, expected) in [
            (
                Mode::Collision,
                None,
                json!({"state":"rejected","reason":"collision","providerStatus":412}),
            ),
            (
                Mode::Normal,
                Some(StatusCode::FORBIDDEN),
                json!({"state":"rejected","reason":"provider-rejected","providerStatus":403}),
            ),
            (
                Mode::Unreadable,
                None,
                json!({"state":"uncertain","collectionId":cid,"id":null}),
            ),
            (
                Mode::Altered,
                None,
                json!({"state":"uncertain","collectionId":cid,"id":null}),
            ),
            (
                Mode::LoseAck,
                None,
                json!({"state":"uncertain","collectionId":cid,"id":null}),
            ),
        ] {
            {
                let mut fixture = state.lock().unwrap();
                fixture.mode = mode.clone();
                fixture.fail_write = write_code;
            }
            assert_eq!(
                saved(&app, token, name, create(cid), raw).await,
                expected,
                "{mode:?}"
            );
            let remote = {
                let fixture = state.lock().unwrap();
                let call = fixture
                    .calls
                    .iter()
                    .rev()
                    .find(|call| call.method == "PUT")
                    .unwrap();
                if mode == Mode::Collision {
                    assert_eq!(
                        fixture.objects[&call.path],
                        ("\"collision\"".into(), PRIVATE.into())
                    );
                }
                call.path.clone()
            };
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM items WHERE url=?")
                    .bind(format!("{base}{remote}"))
                    .fetch_one(&db)
                    .await
                    .unwrap(),
                0
            );
        }
        let stale = json!({"state":"rejected","reason":"stale","providerStatus":412});
        let target = replace(obj, &tag);
        {
            let mut fixture = state.lock().unwrap();
            fixture.mode = Mode::Normal;
            fixture.fail_write = None;
            fixture.insert(path, "\"stale\"", raw);
        }
        let before = state.lock().unwrap().calls.len();
        assert_eq!(saved(&app, token, name, target.clone(), raw).await, stale);
        assert_eq!(state.lock().unwrap().calls.len(), before + 1);
        state.lock().unwrap().insert(
            path,
            tag.as_str().unwrap(),
            &raw.replace("UID:outcome", "UID:remote"),
        );
        assert_eq!(
            put(&app, token, name, target.clone(), raw).await["isError"],
            true
        );
        {
            let mut fixture = state.lock().unwrap();
            fixture.insert(path, tag.as_str().unwrap(), raw);
            fixture.mode = Mode::StaleDuringPut;
        }
        assert_eq!(saved(&app, token, name, target.clone(), raw).await, stale);
        assert_eq!(state.lock().unwrap().objects[path].0, "\"changed\"");
        {
            let mut fixture = state.lock().unwrap();
            fixture.insert(path, tag.as_str().unwrap(), raw);
            fixture.mode = Mode::LoseAck;
        }
        assert_eq!(
            saved(&app, token, name, target, raw).await,
            json!({"state":"uncertain","collectionId":cid,"id":obj})
        );
        assert_eq!(
            sqlx::query_scalar::<_, Option<String>>("SELECT etag FROM items WHERE id=?")
                .bind(obj.as_i64().unwrap())
                .fetch_one(&db)
                .await
                .unwrap(),
            None
        );
    }
}
