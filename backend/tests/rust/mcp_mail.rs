use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use uuid::Uuid;

use crate::{
    imap_http::provider_env,
    mail_mutations::{listed, moves},
    mcp::{oauth_access, oauth_client, rpc, seed_mail, tool},
    oauth::tool_contract,
    openapi::{elements, resolve, strings},
    provider::Peer,
    scripted_imap::{Scripted, Step, accepted, disconnect, examine, fetch, finished, select},
    support::{App, string},
};

const SCOPES: [&str; 7] = [
    "calendar.read",
    "calendar.write",
    "contacts.read",
    "contacts.write",
    "mail.read",
    "mail.send",
    "mail.write",
];

async fn listing(app: &App, token: &str) -> BTreeMap<String, Value> {
    let response = rpc(app, token, "tools/list", Value::Null).await;
    elements(&response["result"]["tools"])
        .iter()
        .map(|tool| (string(&tool["name"]).to_owned(), tool.clone()))
        .collect()
}

async fn data(app: &App, token: &str, name: &str, args: Value) -> Value {
    let response = tool(app, token, name, args).await;
    response
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{name}: {response}"))
        .clone()
}

async fn invalid(app: &App, token: &str, name: &str, args: Value) {
    assert_eq!(
        tool(app, token, name, args).await["isError"],
        true,
        "{name}"
    );
}

async fn remote(
    app: &App,
    token: &str,
    peer: &Scripted,
    name: &str,
    args: Value,
    steps: Vec<Step>,
) -> Value {
    let done = peer.expect(steps);
    let result = data(app, token, name, args).await;
    finished(done).await;
    result
}

fn key() -> String {
    Uuid::new_v4().to_string()
}

#[tokio::test]
async fn oauth_mcp_mail_action_replay_status_and_undo() {
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    let peer = Scripted::start("fixture").await;
    let account = peer.account(&app, &owner, json!({})).await;
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity)
        VALUES(17,1,'INBOX','INBOX',1,'inbox',42),(18,1,'Archive','Archive',1,'archive',47);
        INSERT INTO messages(id,identity,subject,from_address,text,size,body_cached)
        VALUES(1017,'action','Synthetic action','fixture@example.test','Body',4,1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(117,1017,17,42,117);")
        .execute(&db).await.unwrap();
    let client = oauth_client(&app).await;
    let token = oauth_access(&app, &owner, &client, &["mail.read", "mail.write"]).await;
    let mut body = json!({"placementIds":[117],"requestId":key(),"read":true});
    let read = remote(
        &app,
        &token,
        &peer,
        "mail_mark_read",
        body.clone(),
        vec![
            select("INBOX", 42),
            fetch(117, r"\Answered private-keyword"),
            accepted(r"UID STORE 117 +FLAGS.SILENT (\Seen)"),
            fetch(117, r"\Answered \Seen private-keyword"),
        ],
    )
    .await;
    assert_eq!(read["state"], "done");
    assert_eq!(
        data(&app, &token, "mail_mark_read", body.clone()).await,
        read
    );
    body["read"] = json!(false);
    invalid(&app, &token, "mail_mark_read", body).await;
    let flagged = remote(
        &app,
        &token,
        &peer,
        "mail_set_flag",
        json!({"placementIds":[117],"requestId":key(),"flagged":true}),
        vec![
            select("INBOX", 42),
            fetch(117, r"\Answered \Seen"),
            accepted(r"UID STORE 117 +FLAGS.SILENT (\Flagged)"),
            fetch(117, r"\Answered \Flagged \Seen"),
        ],
    )
    .await;
    assert_eq!(flagged["state"], "done");
    assert!(strings(&flagged["changes"][0]["after"]["flags"]).contains(r"\Flagged"));
    let moved = remote(
        &app,
        &token,
        &peer,
        "mail_move",
        json!({"placementIds":[117],"requestId":key(),"destination":"archive","accountId":account}),
        moves("INBOX", 42, 117, "Archive", 47, Some(118)),
    )
    .await;
    assert_eq!(moved["state"], "done");
    assert_eq!(
        data(
            &app,
            &token,
            "mail_action_status",
            json!({"id":moved["id"]})
        )
        .await,
        moved
    );
    let undone = remote(
        &app,
        &token,
        &peer,
        "mail_undo",
        json!({"actionId":moved["id"],"requestId":key()}),
        moves("Archive", 47, 118, "INBOX", 42, Some(119)),
    )
    .await;
    assert_eq!(undone["state"], "done");
    assert_eq!(undone["undoOf"], moved["id"]);
}

#[tokio::test]
async fn mcp_message_reads_and_labels_span_copies_while_replies_select_a_placement() {
    let mut app = App::new();
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    let client = oauth_client(&app).await;
    let token = oauth_access(&app, &owner, &client, &["mail.read", "mail.write"]).await;
    app.get("/api/messages", Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    seed_mail(&db, 101, "Two folders").await;
    sqlx::raw_sql(
        "INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES(2,1,'Archive','Archive','archive',3);
         INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen,flagged,sent_at)
            VALUES(1102,101,2,3,7,1,1,1700000000);",
    ).execute(&db).await.unwrap();

    let tag = data(
        &app,
        &token,
        "mail_label_create",
        json!({"name":"Both","color":"teal"}),
    )
    .await;
    let label = json!({"tagId":tag["id"], "messageIds":[101], "action":"apply"});
    assert_eq!(
        data(&app, &token, "mail_label_change", label).await["updated"],
        1
    );
    let labeled = data(&app, &token, "mail_search", json!({"tagId":tag["id"]})).await;
    let items = elements(&labeled["items"]);
    assert_eq!(items.len(), 2);
    assert!(items.iter().all(|hit| hit["id"] == 101));
    let detail = data(&app, &token, "mail_get", json!({"id":101})).await;
    let copies = elements(&detail["placements"]);
    assert_eq!(copies.len(), 2);
    assert_eq!(copies[0]["placementId"], 1101);
    assert_eq!(copies[0]["unread"], true);
    assert_eq!(copies[1]["placementId"], 1102);
    assert_eq!(copies[1]["unread"], false);
    assert_eq!(copies[1]["flagged"], true);
    let labels = data(&app, &token, LABELS, json!({"messageIds":[101]})).await;
    assert_eq!(labels["indexedMessages"], 1);
    assert_eq!(labels["selection"]["tags"][0]["selected"], 1);

    invalid(&app, &token, "mail_get", json!({"id":1102})).await;
    invalid(
        &app,
        &token,
        "mail_mark_read",
        json!({"messageIds":[101],"read":true,"requestId":key()}),
    )
    .await;
    invalid(
        &app,
        &token,
        "mail_draft_create",
        json!({"mode":"reply","placementId":101}),
    )
    .await;
    let reply = data(
        &app,
        &token,
        "mail_draft_create",
        json!({"mode":"reply","placementId":1102}),
    )
    .await;
    assert_eq!(reply["to"], json!(["sender@example.test"]));
    let source: i64 = sqlx::query_scalar("SELECT source_message_id FROM drafts WHERE id=?")
        .bind(string(&reply["id"]))
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(source, 101);

    // Old UID generations must not make an otherwise hidden message readable.
    sqlx::query("UPDATE folders SET uid_validity=99")
        .execute(&db)
        .await
        .unwrap();
    invalid(&app, &token, "mail_get", json!({"id":101})).await;
    invalid(
        &app,
        &token,
        "mail_attachment_get",
        json!({"id":101,"index":0}),
    )
    .await;
    assert_eq!(
        data(&app, &token, "index_status", json!({})).await["indexedMessages"],
        0
    );
}

const LABELS: &str = "mail_labels_selection";
const FOLDER: &str = "mail_folder_manage";
const ORGANIZER_WRITES: [&str; 6] = [
    FOLDER,
    "mail_label_change",
    "mail_label_create",
    "mail_label_delete",
    "mail_label_retry",
    "mail_label_update",
];

#[tokio::test]
async fn mcp_organizer_scopes_label_selection_and_replay_safe_folder_writes() {
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    for (user, message, subject) in [(&owner, 101, "Alice fixture"), (&other, 202, "Bob fixture")] {
        app.get("/api/messages", Some(user), 200).await;
        seed_mail(&app.db(Some(user)).await, message, subject).await;
    }
    let db = app.db(Some(&owner)).await;
    let client = oauth_client(&app).await;
    let read = oauth_access(&app, &owner, &client, &["mail.read"]).await;
    let write = oauth_access(&app, &owner, &client, &["mail.write"]).await;
    let full = oauth_access(&app, &owner, &client, &SCOPES).await;
    let other_read = oauth_access(&app, &other, &client, &["mail.read"]).await;
    let other_write = oauth_access(&app, &other, &client, &["mail.write"]).await;
    let readers = listing(&app, &read).await;
    let writers = listing(&app, &write).await;
    assert!(readers.contains_key(LABELS));
    assert!(!writers.contains_key(LABELS));
    for name in ORGANIZER_WRITES {
        assert!(!readers.contains_key(name));
        assert_eq!(writers[name]["_meta"]["postroom/scope"], "mail.write");
        let denied = tool(&app, &read, name, json!({})).await;
        assert_eq!(denied["isError"], true);
        assert!(string(&denied["content"][0]["text"]).contains("needs mail.write"));
    }
    assert_eq!(readers[LABELS]["_meta"]["postroom/scope"], "mail.read");
    invalid(&app, &write, LABELS, json!({})).await;
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    tool_contract(&app, &full, schemas).await;
    let folder = elements(&schemas["ToolCallParams"]["oneOf"])
        .iter()
        .find(|schema| schema["properties"]["name"]["enum"][0] == FOLDER)
        .unwrap();
    assert!(strings(&folder["required"]).contains("arguments"));
    let args = &writers[FOLDER]["inputSchema"];
    assert_eq!(
        resolve(&spec, &folder["properties"]["arguments"])["oneOf"],
        args["oneOf"]
    );
    for variant in elements(&args["oneOf"]) {
        let kind = string(&variant["properties"]["action"]["const"]);
        let expected = match kind {
            "create" => &["action", "path", "requestId"][..],
            "rename" => &["action", "path", "destination", "requestId"],
            _ => panic!("{kind}"),
        };
        assert_eq!(
            strings(&variant["required"]),
            expected.iter().copied().collect()
        );
    }
    for name in ["mail_label_create", "mail_label_update"] {
        assert!(
            writers[name]["inputSchema"]["properties"]
                .get("priority")
                .is_none()
        );
    }
    assert_eq!(
        strings(&readers[LABELS]["inputSchema"]["$defs"]["McpLabelCollection"]["enum"]),
        ["sent", "archive", "junk", "trash"].into_iter().collect()
    );

    invalid(
        &app,
        &write,
        "mail_label_create",
        json!({"name":"Fixture","color":"teal","bundle":true,"priority":2}),
    )
    .await;
    let tag = data(
        &app,
        &write,
        "mail_label_create",
        json!({"name":"Fixture","color":"teal","bundle":true}),
    )
    .await;
    let tag_id = tag["id"].as_i64().unwrap();
    let unused = data(
        &app,
        &write,
        "mail_label_create",
        json!({"name":"Unused","color":"blue"}),
    )
    .await;
    assert_eq!(
        data(
            &app,
            &write,
            "mail_label_delete",
            json!({"id":unused["id"]})
        )
        .await,
        json!({"deleted":true,"id":unused["id"]})
    );
    invalid(
        &app,
        &other_write,
        "mail_label_update",
        json!({"id":tag_id,"name":"Fixture","color":"teal","bundle":true}),
    )
    .await;
    invalid(
        &app,
        &other_write,
        "mail_label_delete",
        json!({"id":tag_id}),
    )
    .await;
    assert_eq!(
        data(&app, &other_read, LABELS, json!({})).await["tags"],
        json!([])
    );
    for args in [
        json!({"accountId":2}),
        json!({"collection":"drafts"}),
        json!({"collection":"outbox"}),
        json!({"folder":"INBOX","collection":"sent"}),
        json!({"messageIds":[202]}),
    ] {
        invalid(&app, &read, LABELS, args).await;
    }
    invalid(&app, &other_read, LABELS, json!({"messageIds":[101]})).await;
    invalid(
        &app,
        &write,
        "mail_label_change",
        json!({"tagId":tag_id,"messageIds":[202],"action":"apply"}),
    )
    .await;
    // A handler's validation message reaches the agent instead of a generic refusal.
    let rejected = tool(&app, &read, "mail_search", json!({"after":"2026-01-01"})).await;
    assert_eq!(rejected["isError"], true);
    assert_eq!(rejected["content"][0]["text"], "Invalid mail filters.");
    let scoped = data(&app, &read, LABELS, json!({"folder":"INBOX","accountId":1})).await;
    assert_eq!(scoped["indexedMessages"], 1);
    assert_eq!(scoped["tags"], json!([tag]));
    assert_eq!(scoped["warnings"], json!([]));
    assert!(scoped["bundleCounts"].is_array());
    assert!(scoped.get("selection").is_none());
    assert_eq!(scoped["mirroring"][0]["mailAccountId"], 1);
    assert_eq!(
        data(&app, &read, LABELS, json!({"collection":"archive"})).await["indexedMessages"],
        0
    );
    invalid(
        &app,
        &read,
        LABELS,
        json!({"collection":"archive","messageIds":[101]}),
    )
    .await;
    sqlx::query("UPDATE folders SET role='archive' WHERE id=1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        data(
            &app,
            &read,
            LABELS,
            json!({"collection":"archive","messageIds":[101]})
        )
        .await["indexedMessages"],
        1
    );
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity) VALUES(3,1,'Sent','Sent',1,'sent',9);
        INSERT INTO messages(id,identity,subject,from_address,size)
        VALUES(102,'fixture-other','Second fixture','other@example.test',0);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen) VALUES(1102,102,3,9,13,1);").execute(&db).await.unwrap();
    assert_eq!(
        data(
            &app,
            &read,
            LABELS,
            json!({"collection":"sent","messageIds":[102]})
        )
        .await["indexedMessages"],
        1
    );
    invalid(
        &app,
        &read,
        LABELS,
        json!({"folder":"INBOX","messageIds":[101,102]}),
    )
    .await;
    app.write(
        Method::PUT,
        "/api/tags/mirroring/1",
        Some(&owner),
        json!({"enabled":true}),
        200,
    )
    .await;
    sqlx::query(r#"UPDATE placements SET keywords='["external-keyword"]' WHERE message_id=101"#)
        .execute(&db)
        .await
        .unwrap();
    for (action, count) in [("apply", 1), ("remove", 0), ("accept", 1), ("reject", 0)] {
        assert_eq!(
            data(
                &app,
                &write,
                "mail_label_change",
                json!({"action":action,"tagId":tag_id,"messageIds":[101,101]})
            )
            .await,
            json!({"updated":1})
        );
        let selection = data(
            &app,
            &read,
            LABELS,
            json!({"accountId":1,"messageIds":[101]}),
        )
        .await;
        assert_eq!(selection["selection"]["total"], 1);
        assert_eq!(selection["selection"]["tags"][0]["selected"], count);
        let bundled = elements(&selection["bundleCounts"])
            .iter()
            .find(|row| row["id"] == tag_id)
            .map_or(0, |row| row["count"].as_i64().unwrap());
        assert_eq!(bundled, count);
        assert_eq!(
            selection["selection"]["providerLabels"],
            json!([{"mailAccountId":1,"keyword":"external-keyword","selected":1,"total":1}])
        );
        assert_eq!(selection["mirroring"][0]["enabled"], true);
        assert_eq!(selection["mirroring"][0]["pending"], 1);
        invalid(&app, &write, "mail_label_delete", json!({"id":tag_id})).await;
        let mixed = data(&app, &read, LABELS, json!({"messageIds":[101,102]})).await;
        assert_eq!(mixed["selection"]["total"], 2);
        assert_eq!(mixed["selection"]["tags"][0]["selected"], count);
    }
    let key = || {
        sqlx::query_as::<_, (String, i64)>("SELECT mirror_keyword,position FROM tags WHERE id=?")
            .bind(tag_id)
            .fetch_one(&db)
    };
    let before = key().await.unwrap();
    let edited = data(
        &app,
        &write,
        "mail_label_update",
        json!({"id":tag_id,"name":"Renamed","color":"orange"}),
    )
    .await;
    assert_eq!(edited["name"], "Renamed");
    assert_eq!(edited["bundle"], true);
    assert!(!before.0.is_empty());
    assert_eq!(key().await.unwrap(), before);
    sqlx::query("UPDATE work SET state='failed',attempts=3 WHERE kind='keyword'")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        data(&app, &other_write, "mail_label_retry", json!({})).await,
        json!({"queued":0,"checking":0})
    );
    assert_eq!(
        data(&app, &write, "mail_label_retry", json!({})).await,
        json!({"queued":1,"checking":0})
    );
    sqlx::query("UPDATE work SET state='uncertain',payload=json_set(payload,'$.writing',1) WHERE kind='keyword'")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        data(&app, &write, "mail_label_retry", json!({})).await,
        json!({"queued":0,"checking":1})
    );
    sqlx::query("DELETE FROM work WHERE kind='keyword'")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        data(&app, &write, "mail_label_delete", json!({"id":tag_id})).await["deleted"],
        true
    );

    let peer = Scripted::start("fixture").await;
    let account = peer.account(&app, &owner, json!({})).await;
    let create = json!({"action":"create","path":"Café","accountId":account,"requestId":Uuid::new_v4().to_string()});
    invalid(&app, &other_write, FOLDER, create.clone()).await;
    for (field, value) in [
        ("action", json!("delete")),
        ("destination", json!("Unsupported")),
        ("action", json!("rename")),
        ("path", json!("INBOX")),
        ("requestId", json!("invalid")),
    ] {
        let mut bad = create.clone();
        bad[field] = value;
        invalid(&app, &write, FOLDER, bad).await;
    }
    invalid(
        &app,
        &write,
        FOLDER,
        json!({"action":"create","path":"Ambiguous","requestId":Uuid::new_v4().to_string()}),
    )
    .await;
    let wire = "Caf&AOk-";
    let mut steps = listed(&[]);
    steps.push(accepted(format!("CREATE \"{wire}\"")));
    steps.extend(listed(&[(wire, "")]));
    let created = remote(&app, &write, &peer, FOLDER, create.clone(), steps).await;
    assert_eq!(created["state"], "applied");
    assert_eq!(created["mailAccountId"], account);
    assert_eq!(data(&app, &write, FOLDER, create).await, created);
    let rename = json!({"action":"rename","path":"Café","destination":"Work","requestId":Uuid::new_v4().to_string(),"accountId":account});
    let mut steps = listed(&[(wire, "")]);
    steps.push(accepted(format!("RENAME \"{wire}\" \"Work\"")));
    steps.extend(listed(&[("Work", "")]));
    steps.push(examine("Work", 45));
    let renamed = remote(&app, &write, &peer, FOLDER, rename.clone(), steps).await;
    assert_eq!(renamed["state"], "applied");
    assert_eq!(renamed["destination"], "Work");
    assert_eq!(data(&app, &write, FOLDER, rename).await, renamed);
    let unknown = json!({"action":"rename","path":"Work","destination":"Lost","requestId":Uuid::new_v4().to_string(),"accountId":account});
    let mut steps = listed(&[("Work", "")]);
    steps.push(disconnect(r#"RENAME "Work" "Lost""#));
    let uncertain = remote(&app, &write, &peer, FOLDER, unknown.clone(), steps).await;
    assert_eq!(uncertain["state"], "uncertain");
    assert_eq!(data(&app, &write, FOLDER, unknown).await, uncertain);
}

const FLAGS: &str = "mail_flags_change";
const ORIGINAL: [&str; 4] = [
    r"\Answered",
    "keep-keyword",
    "Postroom-Protected",
    "LegacyManaged",
];
const PERSISTENT: &str = r"\Seen \Flagged \Answered \Draft \*";

type FlagWrite = (String, i64, char, Vec<String>);

struct Flags {
    connections: AtomicUsize,
    permanent: Mutex<&'static str>,
    writes: Mutex<Vec<FlagWrite>>,
    flags: Mutex<BTreeMap<i64, BTreeSet<String>>>,
    drop_ack: std::sync::atomic::AtomicBool,
}

impl Flags {
    async fn start() -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            connections: AtomicUsize::new(0),
            permanent: Mutex::new(PERSISTENT),
            writes: Mutex::default(),
            flags: Mutex::new(
                (10..=15)
                    .map(|uid| (uid, ORIGINAL.into_iter().map(str::to_owned).collect()))
                    .collect(),
            ),
            drop_ack: std::sync::atomic::AtomicBool::new(true),
        });
        let peer = Peer::tls({
            let state = state.clone();
            move |stream| {
                let state = state.clone();
                async move {
                    state.connections.fetch_add(1, Ordering::SeqCst);
                    let mut io = BufReader::new(stream);
                    io.write_all(b"* OK synthetic flag fixture\r\n")
                        .await
                        .unwrap();
                    let mut folder = String::new();
                    let mut line = String::new();
                    while matches!(io.read_line(&mut line).await,Ok(n) if n>0) {
                        let (tag, command) = line.trim_end().split_once(' ').unwrap();
                        let Some(reply) = state.reply(&mut folder, command, tag) else {
                            break;
                        };
                        io.write_all(reply.as_bytes()).await.unwrap();
                        line.clear();
                    }
                }
            }
        })
        .await;
        (peer, state)
    }

    fn reply(&self, folder: &mut String, command: &str, tag: &str) -> Option<String> {
        let response = if command.starts_with("LOGIN ") {
            assert_eq!(
                command,
                format!("LOGIN \"reader\" \"{}\"", crate::imap_http::PASSWORD)
            );
            format!("{tag} OK fixture complete\r\n")
        } else if let Some((verb, selected)) = command
            .split_once(" \"")
            .filter(|(verb, _)| matches!(*verb, "SELECT" | "EXAMINE"))
        {
            *folder = selected.trim_end_matches('"').into();
            let validity = if folder == "Archive" { 77 } else { 42 };
            let access = if verb == "SELECT" {
                "READ-WRITE"
            } else {
                "READ-ONLY"
            };
            format!(
                "* OK [UIDVALIDITY {validity}] fixture validity\r\n* OK [PERMANENTFLAGS ({})] fixture flags\r\n{tag} OK [{access}] selected\r\n",
                self.permanent.lock().unwrap()
            )
        } else if let Some(fetch) = command.strip_prefix("UID FETCH ") {
            let uid = fetch
                .strip_suffix(" (UID FLAGS)")
                .unwrap()
                .parse::<i64>()
                .unwrap();
            let flags = self.flags.lock().unwrap()[&uid]
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join(" ");
            format!("* 1 FETCH (UID {uid} FLAGS ({flags}))\r\n{tag} OK done\r\n")
        } else if let Some(store) = command.strip_prefix("UID STORE ") {
            let (uid, tail) = store.split_once(' ').unwrap();
            let uid = uid.parse::<i64>().unwrap();
            let operator = tail.chars().next().unwrap();
            let requested: Vec<_> = tail[1..]
                .strip_prefix("FLAGS.SILENT (")
                .unwrap()
                .strip_suffix(')')
                .unwrap()
                .split_whitespace()
                .map(str::to_owned)
                .collect();
            self.writes
                .lock()
                .unwrap()
                .push((folder.clone(), uid, operator, requested.clone()));
            let mut rows = self.flags.lock().unwrap();
            let flags = rows.get_mut(&uid).unwrap();
            if uid != 11 {
                for flag in requested
                    .iter()
                    .take(if uid == 14 { 1 } else { requested.len() })
                {
                    flags.retain(|old| !old.eq_ignore_ascii_case(flag));
                    if operator == '+' {
                        flags.insert(flag.clone());
                    }
                }
            }
            if uid == 13 && self.drop_ack.swap(false, Ordering::SeqCst) {
                return None;
            }
            if matches!(uid, 11 | 14) {
                format!("{tag} NO synthetic private provider diagnostic\r\n")
            } else {
                format!("{tag} OK done\r\n")
            }
        } else {
            panic!("unexpected flag fixture command {command:?}")
        };
        Some(response)
    }
}

fn flags_args(ids: &[i64], flags: &[&str], add: bool) -> Value {
    json!({"placementIds":ids,"flags":flags,"add":add})
}

async fn cached(db: &SqlitePool, id: i64) -> (BTreeSet<String>, bool, bool) {
    let (keywords, seen, flagged, answered, draft): (String, bool, bool, bool, bool) =
        sqlx::query_as("SELECT keywords,seen,flagged,answered,draft FROM placements WHERE id=?")
            .bind(id)
            .fetch_one(db)
            .await
            .unwrap();
    let mut flags: BTreeSet<String> = serde_json::from_str(&keywords).unwrap();
    for (enabled, flag) in [
        (seen, r"\Seen"),
        (flagged, r"\Flagged"),
        (answered, r"\Answered"),
        (draft, r"\Draft"),
    ] {
        if enabled {
            flags.insert(flag.to_owned());
        }
    }
    (flags, !seen, flagged)
}

#[tokio::test]
async fn mcp_mail_flags_validate_scope_and_read_back_confirmed_provider_state() {
    let (peer, state) = Flags::start().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.write(
        Method::POST,
        crate::imap_http::ACCOUNTS,
        Some(&owner),
        json!({"type":"mail","label":"Synthetic","email":"reader@example.test",
        "imap":{"host":"127.0.0.1","port":peer.port,"security":"tls","username":"reader","password":crate::imap_http::PASSWORD}}),
        200,
    )
    .await;
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,selectable,uid_validity)
        VALUES(1,1,'INBOX','INBOX',1,42),(2,1,'Archive','Archive',1,41);
        INSERT INTO tags(name,color,description,mirror_keyword) VALUES('Fixture','teal','','LegacyManaged');")
        .execute(&db).await.unwrap();
    let original: BTreeSet<_> = ORIGINAL.into_iter().map(str::to_owned).collect();
    for (id, uid) in (101..=106).zip(10..=15) {
        let (folder, generation) = if id == 103 { (2, 41) } else { (1, 42) };
        sqlx::query(
            "INSERT INTO messages(id,identity,subject,from_address,text,size,body_cached)
            VALUES(?,?,'Flag fixture','sender@example.test','Fixture',7,1)",
        )
        .bind(id + 1000)
        .bind(format!("flags-{id}"))
        .execute(&db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,answered,keywords) VALUES(?,?,?,?,?,1,?)")
            .bind(id).bind(id + 1000).bind(folder).bind(generation).bind(uid).bind(json!(&ORIGINAL[1..]).to_string()).execute(&db).await.unwrap();
    }
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["mail.read"]).await;
    let writer = oauth_access(&app, &owner, &client, &["mail.write"]).await;
    let outsider = oauth_access(&app, &other, &client, &["mail.write"]).await;
    let full = oauth_access(&app, &owner, &client, &SCOPES).await;
    assert!(!listing(&app, &reader).await.contains_key(FLAGS));
    let denied = tool(&app, &reader, FLAGS, flags_args(&[101], &[r"\Seen"], true)).await;
    assert_eq!(denied["isError"], true);
    assert!(string(&denied["content"][0]["text"]).contains("needs mail.write"));
    let listed = listing(&app, &writer).await;
    let def = &listed[FLAGS];
    assert_eq!(def["_meta"]["postroom/scope"], "mail.write");
    assert_eq!(def["annotations"]["idempotentHint"], true);
    assert_eq!(def["annotations"]["readOnlyHint"], false);
    let args = &def["inputSchema"];
    assert_eq!(
        strings(&args["required"]),
        ["placementIds", "flags", "add"].into_iter().collect()
    );
    assert_eq!(args["additionalProperties"], false);
    assert_eq!(args["properties"]["placementIds"]["maxItems"], 100);
    assert_eq!(args["properties"]["flags"]["maxItems"], 20);
    assert_eq!(args["properties"]["add"]["type"], "boolean");
    assert_eq!(
        strings(&def["outputSchema"]["required"]),
        ["changes", "failures"].into_iter().collect()
    );
    assert_eq!(
        strings(&def["outputSchema"]["$defs"]["FlagFailureStatus"]["enum"]),
        ["failed", "uncertain"].into_iter().collect()
    );
    let api = app.get("/openapi.json", None, 200).await;
    let schemas = &api["components"]["schemas"];
    tool_contract(&app, &full, schemas).await;
    let variant = elements(&schemas["ToolCallParams"]["oneOf"])
        .iter()
        .find(|schema| schema["properties"]["name"]["enum"][0] == FLAGS)
        .unwrap();
    assert_eq!(
        variant["properties"]["arguments"]["$ref"],
        "#/components/schemas/MailFlagsChange"
    );
    assert!(
        elements(&schemas["ToolData"]["anyOf"])
            .contains(&json!({"$ref":"#/components/schemas/MailFlagsResult"}))
    );

    let before = state.connections.load(Ordering::SeqCst);
    for flag in [
        r"\Deleted",
        r"\Recent",
        r"\Unknown",
        "postROOM-protected",
        "legacymanaged",
        "bad atom",
        "bad\r\nNOOP",
        "bad)atom",
        "bad*",
        "bad]",
        &"a".repeat(129),
        "æ",
        "",
    ] {
        for add in [true, false] {
            invalid(
                &app,
                &writer,
                FLAGS,
                flags_args(&[101], &[r"\Seen", flag], add),
            )
            .await;
        }
    }
    for (ids, flags) in [
        (&[][..], &[r"\Seen"][..]),
        (&[0], &[r"\Seen"]),
        (&[101; 101], &[r"\Seen"]),
        (&[101], &[]),
        (&[101], &["keyword"; 21]),
    ] {
        invalid(&app, &writer, FLAGS, flags_args(ids, flags, true)).await;
    }
    for (token, id) in [(&writer, 999), (&outsider, 101)] {
        assert_eq!(
            data(&app, token, FLAGS, flags_args(&[id], &[r"\Seen"], true)).await,
            json!({"changes":[],"failures":[
            {"id":id,"status":"failed","error":"The requested message was not found in your index."}]})
        );
    }
    #[cfg(unix)]
    {
        use rustix::fs::{FlockOperation, flock};
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(app.path().join("users").join(&owner.id).join("imap-1.lock"))
            .unwrap();
        flock(&lock, FlockOperation::NonBlockingLockExclusive).unwrap();
        let locked = data(&app, &writer, FLAGS, flags_args(&[101], &[r"\Seen"], true)).await;
        assert_eq!(locked["changes"], json!([]));
        assert!(string(&locked["failures"][0]["error"]).contains("busy"));
    }
    assert_eq!(state.connections.load(Ordering::SeqCst), before);
    let cursor = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT coalesce(max(id),0) FROM live_events WHERE topic='mail'",
        )
        .fetch_one(&db)
    };
    let before = cursor().await.unwrap();
    let add_flags = [
        r"\sEeN",
        r"\Flagged",
        r"\Answered",
        r"\Draft",
        "$Forwarded",
        "Case-KW",
        "case-kw",
    ];
    let change = data(
        &app,
        &writer,
        FLAGS,
        flags_args(&[101, 102, 103, 999, 101], &add_flags, true),
    )
    .await;
    let remote = state.flags.lock().unwrap()[&10].clone();
    assert_eq!(change["changes"], json!([{"id":101,"flags":remote}]));
    assert_eq!(cached(&db, 101).await, (remote.clone(), false, true));
    assert!(original.is_subset(&remote));
    {
        let observed = state.writes.lock().unwrap();
        let [write, rejected] = observed.as_slice() else {
            panic!("{observed:?}")
        };
        assert_eq!(
            write,
            &(
                "INBOX".into(),
                10,
                '+',
                [r"\Seen", r"\Flagged", r"\Draft", "$Forwarded", "Case-KW"]
                    .into_iter()
                    .map(str::to_owned)
                    .collect()
            )
        );
        assert_eq!(rejected.1, 11);
    }
    let failures: BTreeMap<_, _> = elements(&change["failures"])
        .iter()
        .map(|row| (row["id"].as_i64().unwrap(), row))
        .collect();
    assert_eq!(
        failures.keys().copied().collect::<Vec<_>>(),
        [102, 103, 999]
    );
    assert!(failures.values().all(|row| row["status"] == "failed"));
    assert!(string(&failures[&102]["error"]).contains("rejected"));
    assert!(string(&failures[&103]["error"]).contains("folder changed"));
    for id in [102, 103] {
        assert_eq!(cached(&db, id).await, (original.clone(), true, false));
    }
    assert!(cursor().await.unwrap() > before);
    let before = cursor().await.unwrap();
    assert_eq!(
        data(&app, &writer, FLAGS, flags_args(&[101], &add_flags, true)).await["changes"],
        change["changes"]
    );
    assert_eq!(state.writes.lock().unwrap().len(), 2);
    // The journal publishes the confirmed readback even when no second STORE was needed.
    assert!(cursor().await.unwrap() > before);
    assert_eq!(cached(&db, 101).await, (remote, false, true));
    let restore = [r"\Seen", r"\Flagged", r"\Draft", "$forwarded"];
    for _ in 0..2 {
        assert_eq!(
            data(&app, &writer, FLAGS, flags_args(&[101], &restore, false)).await["failures"],
            json!([])
        );
    }
    let expected: BTreeSet<_> = original
        .iter()
        .cloned()
        .chain(["Case-KW".to_owned()])
        .collect();
    assert_eq!(cached(&db, 101).await, (expected.clone(), true, false));
    assert_eq!(state.flags.lock().unwrap()[&10], expected);
    {
        let writes = state.writes.lock().unwrap();
        assert_eq!(writes.len(), 3);
        assert_eq!(writes[2].2, '-');
        assert_eq!(writes[2].3, restore);
    }
    *state.permanent.lock().unwrap() = r"\*";
    assert_eq!(
        data(&app, &writer, FLAGS, flags_args(&[106], &[r"\Draft"], true)).await["failures"][0]["status"],
        "failed"
    );
    assert_eq!(state.writes.lock().unwrap().len(), 3);
    assert_eq!(
        data(
            &app,
            &writer,
            FLAGS,
            flags_args(&[106], &["plain-keyword"], true)
        )
        .await["failures"],
        json!([])
    );
    *state.permanent.lock().unwrap() = PERSISTENT;
    let lost = data(
        &app,
        &writer,
        FLAGS,
        flags_args(&[104, 106], &["lost-ack"], true),
    )
    .await;
    assert_eq!(
        elements(&lost["failures"])
            .iter()
            .map(|row| (row["id"].as_i64().unwrap(), string(&row["status"])))
            .collect::<Vec<_>>(),
        [(104, "uncertain"), (106, "failed")]
    );
    assert_eq!(lost["changes"], json!([]));
    assert!(state.flags.lock().unwrap()[&13].contains("lost-ack"));
    assert_eq!(cached(&db, 104).await, (original.clone(), true, false));
    assert_eq!(state.writes.lock().unwrap().len(), 5);
    assert_eq!(
        data(
            &app,
            &writer,
            FLAGS,
            flags_args(&[104], &["LOST-ACK"], true)
        )
        .await["failures"],
        json!([])
    );
    let readback = cached(&db, 104).await;
    assert_eq!(readback.0, state.flags.lock().unwrap()[&13]);
    assert_eq!(state.writes.lock().unwrap().len(), 5);
    let partial = data(
        &app,
        &writer,
        FLAGS,
        flags_args(&[105], &["first", "second"], true),
    )
    .await;
    assert_eq!(partial["failures"][0]["status"], "uncertain");
    assert_eq!(
        state.flags.lock().unwrap()[&14],
        original
            .iter()
            .cloned()
            .chain(["first".to_owned()])
            .collect()
    );
    assert_eq!(cached(&db, 105).await, (original, true, false));
    assert_eq!(state.writes.lock().unwrap().len(), 6);
}

fn inspect_wire(name: &str, large: bool) -> String {
    let html = "<p>Fixture HTML</p><img src=\"https://remote.example.invalid/pixel\"><script>fixtureScript()</script>";
    let text = if large {
        "Fixture text".repeat(4500)
    } else {
        "Fixture text".into()
    };
    let html = if large {
        format!("{html}{}", "<p>é padding</p>".repeat(5000))
    } else {
        html.into()
    };
    let mut mime = format!(
        "From: sender@example.test\r\nTo: owner@example.test\r\nSubject: {name}\r\nMessage-ID: <{name}@example.test>\r\n\
        MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"frame\"\r\n\r\n--frame\r\n\
        Content-Type: multipart/alternative; boundary=\"alt\"\r\n\r\n--alt\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n\
        --alt\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n--alt--\r\n"
    );
    for part in 0..if large { 115 } else { 1 } {
        mime.push_str(&format!("--frame\r\nContent-Type: application/octet-stream\r\n\
            Content-Disposition: attachment; filename=\"part-{part}.bin\"\r\nContent-Transfer-Encoding: base64\r\n\r\nZml4dHVyZQ==\r\n"));
    }
    mime.push_str("--frame--\r\n");
    mime
}

async fn inspect_contract(app: &App, reader: &str, writer: &str, full: &str) {
    let spec = app.get("/openapi.json", None, 200).await;
    let schemas = &spec["components"]["schemas"];
    tool_contract(app, full, schemas).await;
    for (token, name, omitted, scope, readonly) in [
        (reader, "mail_inspect", "mail_draft_sync", "mail.read", true),
        (
            writer,
            "mail_draft_sync",
            "mail_inspect",
            "mail.write",
            false,
        ),
    ] {
        let listed = rpc(app, token, "tools/list", Value::Null).await;
        let tools = elements(&listed["result"]["tools"]);
        assert!(tools.iter().all(|tool| tool["name"] != omitted));
        let definition = tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert_eq!(definition["_meta"]["postroom/scope"], scope);
        assert_eq!(definition["annotations"]["readOnlyHint"], readonly);
        assert_eq!(definition["annotations"]["idempotentHint"], true);
        assert_eq!(definition["annotations"]["destructiveHint"], false);
        assert_eq!(definition["inputSchema"]["additionalProperties"], false);
        assert_eq!(definition["inputSchema"]["required"], json!(["id"]));
        let denied = tool(app, token, omitted, json!({})).await;
        assert_eq!(denied["isError"], true);
        assert!(string(&denied["content"][0]["text"]).contains("Reauthorize"));
        let variant = elements(&schemas["ToolCallParams"]["oneOf"])
            .iter()
            .find(|arg| arg["properties"]["name"]["enum"][0] == name)
            .unwrap();
        assert!(strings(&variant["required"]).contains("arguments"));
        assert_eq!(
            resolve(&spec, &variant["properties"]["arguments"])["properties"],
            definition["inputSchema"]["properties"]
        );
        let output = &definition["outputSchema"];
        if readonly {
            for key in ["html", "headers"] {
                assert_eq!(output["properties"][key]["type"], "string");
            }
            assert!(
                BTreeSet::from(["filename", "size", "disposition", "contentType"]).is_subset(
                    &strings(&output["$defs"]["InspectedAttachment"]["required"])
                )
            );
        } else {
            assert_eq!(
                strings(&output["required"]),
                ["id", "revision", "queued", "mirrorStatus"]
                    .into_iter()
                    .collect()
            );
            assert_eq!(output["properties"]["queued"]["type"], "boolean");
            assert_eq!(
                elements(&output["$defs"]["DraftMirrorStatus"]["oneOf"])
                    .iter()
                    .map(|variant| string(&variant["const"]))
                    .collect::<BTreeSet<_>>(),
                ["pending", "unconfirmed", "mirrored", "unavailable"]
                    .into_iter()
                    .collect()
            );
        }
    }
    let returns: BTreeSet<_> = elements(&schemas["ToolData"]["anyOf"])
        .iter()
        .map(|item| string(&item["$ref"]).rsplit('/').next().unwrap())
        .collect();
    assert!(BTreeSet::from(["Inspector", "DraftSyncResult"]).is_subset(&returns));
}

#[tokio::test]
async fn mcp_mail_inspection_is_bounded_and_draft_sync_is_scoped() {
    let (imap, state) = crate::imap_http::Imap::starttls().await;
    state.snapshot(BTreeMap::from([
        (
            "INBOX".to_owned(),
            (
                42,
                BTreeMap::from([
                    (7, (inspect_wire("ordinary", false), String::new())),
                    (8, (inspect_wire("large", true), String::new())),
                ]),
            ),
        ),
        ("Drafts".to_owned(), (43, BTreeMap::new())),
    ]));
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let mut worker = crate::imap_http::start_sync(&app, &owner, &imap).await;
    worker.child.kill().await.unwrap();
    let db = app.db(Some(&owner)).await;
    let server = app.db(None).await;
    let client = oauth_client(&app).await;
    let reader = oauth_access(&app, &owner, &client, &["mail.read"]).await;
    let writer = oauth_access(&app, &owner, &client, &["mail.write"]).await;
    let complete = oauth_access(&app, &owner, &client, &SCOPES).await;
    let other_reader = oauth_access(&app, &other, &client, &["mail.read"]).await;
    let other_writer = oauth_access(&app, &other, &client, &["mail.write"]).await;
    inspect_contract(&app, &reader, &writer, &complete).await;
    let ids: BTreeMap<String, i64> =
        sqlx::query_as::<_, (String, i64)>("SELECT subject,id FROM messages")
            .fetch_all(&db)
            .await
            .unwrap()
            .into_iter()
            .collect();
    let flags = || {
        sqlx::query_as::<_, (i64, bool, String)>(
            "SELECT id,NOT seen,keywords FROM placements ORDER BY id",
        )
        .fetch_all(&db)
    };
    let before = flags().await.unwrap();
    assert!(before.iter().all(|(_, unread, _)| *unread));
    let remote = state.folders.lock().unwrap()["INBOX"].clone();
    let small=tool(&app,&reader,"mail_inspect",json!({"id":ids["ordinary"]})).await["structuredContent"].clone();
    assert!(string(&small["headers"]).contains("Subject: ordinary"));
    assert!(string(&small["text"]).contains("Fixture text"));
    assert!(string(&small["html"]).contains("fixtureScript()"));
    assert_eq!(
        string(&small["messageId"]).trim_matches(['<', '>']),
        "ordinary@example.test"
    );
    assert!(string(&small["sanitizedHtml"]).contains("Fixture HTML"));
    for private in ["fixtureScript()", "remote.example.invalid"] {
        assert!(!string(&small["sanitizedHtml"]).contains(private));
    }
    assert_eq!(small["externalCount"], 1);
    assert_eq!(
        small["attachments"],
        json!([{"filename":"part-0.bin","contentType":"application/octet-stream","size":7,"cid":null,"disposition":"attachment"}])
    );
    let large =
        tool(&app, &reader, "mail_inspect", json!({"id":ids["large"]})).await["structuredContent"]
            .clone();
    assert!(string(&large["html"]).len() <= 64 * 1024);
    assert!(string(&large["text"]).len() <= 40 * 1024);
    assert_eq!(elements(&large["attachments"]).len(), 100);
    assert!(string(&large["sanitizedHtml"]).is_empty());
    assert!(string(&large["sanitizedFallback"]).contains("MCP output limit"));
    let original = app
        .get(
            &format!("/api/messages/{}/inspect", ids["large"]),
            Some(&owner),
            200,
        )
        .await;
    assert!(string(&original["html"]).len() > string(&large["html"]).len());
    assert_eq!(elements(&original["attachments"]).len(), 115);
    for args in [json!({}), json!({"id":0}), json!({"id":9999})] {
        assert_eq!(
            tool(&app, &reader, "mail_inspect", args).await["isError"],
            true
        );
    }
    assert_eq!(
        tool(
            &app,
            &other_reader,
            "mail_inspect",
            json!({"id":ids["ordinary"]})
        )
        .await["isError"],
        true
    );
    assert_eq!(flags().await.unwrap(), before);
    assert!(state.folders.lock().unwrap()["INBOX"] == remote);

    let new = data(&app, &writer, "mail_draft_create", json!({"accountId":1})).await;
    let id = string(&new["id"]);
    let draft = data(
        &app,
        &writer,
        "mail_draft_save",
        json!({"id":id,"revision":new["revision"],"to":[],
        "subject":"Synthetic draft","text":"Fixture draft text"}),
    )
    .await;
    let read = || data(&app, &reader, "mail_drafts", json!({"id":id}));
    assert_eq!(read().await, draft);
    assert_eq!(draft["mirrorStatus"], "pending");
    let revision = &draft["revision"];
    let sync = |with_revision: bool| {
        tool(
            &app,
            &writer,
            "mail_draft_sync",
            if with_revision {
                json!({"id":id,"revision":revision})
            } else {
                json!({"id":id})
            },
        )
    };
    let report = |status: &str, queued: bool| json!({"id":id,"revision":revision,"queued":queued,"mirrorStatus":status});
    let jobs = || {
        sqlx::query_scalar::<_, String>(
            "SELECT state FROM river_job WHERE kind='mail_outbox_followup' ORDER BY id",
        )
        .fetch_all(&server)
    };
    for args in [
        json!({}),
        json!({"id":"invalid"}),
        json!({"id":uuid::Uuid::new_v4().to_string()}),
        json!({"id":id,"revision":-1}),
        json!({"id":id,"revision":new["revision"]}),
    ] {
        assert_eq!(
            tool(&app, &writer, "mail_draft_sync", args).await["isError"],
            true
        );
    }
    assert_eq!(
        tool(&app, &other_writer, "mail_draft_sync", json!({"id":id})).await["isError"],
        true
    );
    assert!(jobs().await.unwrap().is_empty());
    let (a, b) = tokio::join!(sync(true), sync(false));
    let mut responses = [
        a["structuredContent"].clone(),
        b["structuredContent"].clone(),
    ];
    responses.sort_by_key(|row| row["queued"].as_bool().unwrap());
    assert_eq!(
        responses,
        [report("pending", false), report("pending", true)]
    );
    assert_eq!(jobs().await.unwrap(), ["available"]);
    assert_eq!(read().await, draft);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM work WHERE kind='mirror' AND target=?")
            .bind(format!("draft:{id}"))
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );
    // Provider upload and lost-ack recovery run in the mail_delivery integration test.
    sqlx::query("UPDATE drafts SET state='queued' WHERE id=?")
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(sync(false).await["isError"], true);
    let unavailable = data(&app, &other_writer, "mail_draft_create", json!({})).await;
    assert_eq!(
        data(
            &app,
            &other_writer,
            "mail_draft_sync",
            json!({"id":unavailable["id"]})
        )
        .await,
        json!({"id":unavailable["id"],"revision":unavailable["revision"],"queued":false,"mirrorStatus":"unavailable"})
    );
}
