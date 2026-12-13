use std::{fs::OpenOptions, sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    imap_fixture::ListPause,
    imap_http::provider_env,
    openapi::{elements, strings},
    scripted_imap::{
        Scripted, Step, accepted, capabilities, disconnect, examine, fetch, finished, move_uid,
        reply, search, select, status,
    },
    support::{App, User, eventually, fixture_secrets, response, string},
};

const ACTIONS: &str = "/api/actions";
const FOLDERS: &str = "/api/folders";
const TRIAGE: &str = "/api/triage";
const FLAGS: &str = r"\Answered private-keyword";

fn action(id: i64, name: &str) -> Value {
    json!({"action":name,"placementIds":[id],"requestId":Uuid::new_v4().to_string()})
}

pub(crate) fn moves(
    source: &str,
    generation: i64,
    uid: i64,
    target: &str,
    target_generation: i64,
    destination: Option<i64>,
) -> Vec<Step> {
    vec![
        capabilities(),
        status(target, target_generation),
        select(source, generation),
        fetch(uid, FLAGS),
        destination.map_or_else(
            || disconnect(format!("UID MOVE {uid} \"{target}\"")),
            |new| move_uid(uid, target, target_generation, new),
        ),
    ]
}

async fn submit(
    app: &App,
    user: &User,
    peer: &Scripted,
    path: &str,
    body: Value,
    script: Vec<Step>,
    status: u16,
) -> Value {
    let done = peer.expect(script);
    let result = app
        .write(Method::POST, path, Some(user), body, status)
        .await;
    finished(done).await;
    result
}

pub(crate) async fn seed_account(
    app: &App,
    owner: &User,
    db: &SqlitePool,
    peer: &Scripted,
    id: i64,
    name: &str,
) {
    let secret = fixture_secrets::seal(
        app.path(),
        owner.id.parse().unwrap(),
        &format!("account:{id}"),
        b"fixture-action-password",
    )
    .unwrap();
    sqlx::query("INSERT INTO accounts(id,type,label,email,host,port,security,username,secret,next_sync_at)
        VALUES(?,'mail','fixture','fixture@example.test','127.0.0.1',?,'tls',?,?,unixepoch()+86400)")
        .bind(id).bind(peer.peer.port).bind(name).bind(secret).execute(db).await.unwrap();
}

async fn setup() -> (App, User, User, Scripted, SqlitePool) {
    let peer = Scripted::start("fixture").await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.get(ACTIONS, Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    seed_account(&app, &owner, &db, &peer, 1, "fixture").await;
    for (id, name, role, validity) in [
        (1, "INBOX", Some("inbox"), 42),
        (2, "Archive", Some("archive"), 47),
        (3, "Trash", Some("trash"), 48),
        (4, "Junk", Some("junk"), 49),
        (5, "Projects", None, 50),
    ] {
        sqlx::query("INSERT INTO folders(id, account_id, path, name, selectable, role, uid_validity, message_count)
            VALUES (?,1,?,?,1,?,?,?)").bind(id).bind(name).bind(name).bind(role).bind(validity)
            .bind(id==1).execute(&db).await.unwrap();
    }
    (app, owner, other, peer, db)
}

async fn seed(db: &SqlitePool, id: i64, uid: i64, day: Option<&str>) {
    sqlx::query(
        "INSERT INTO messages(id,identity,subject,from_address,text,size,body_cached,sent_at)
        VALUES(?,?,'Synthetic fixture','fixture@example.test','Body',4,1,unixepoch(?))",
    )
    .bind(id + 1000)
    .bind(format!("fixture-{id}"))
    .bind(day)
    .execute(db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at) VALUES(?,?,1,42,?,unixepoch(?))")
        .bind(id).bind(id+1000).bind(uid).bind(day).execute(db).await.unwrap();
}

fn contract(spec: &Value) {
    let paths = &spec["paths"];
    let details = &paths["/api/actions/{id}"]["get"];
    assert_eq!(details["parameters"][0]["in"], "path");
    assert_eq!(details["parameters"][0]["name"], "id");
    assert_eq!(paths[ACTIONS]["get"]["parameters"][0]["in"], "query");
    let post = &paths[ACTIONS]["post"];
    assert_eq!(
        post["requestBody"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/MailActionRequest"
    );
    assert_eq!(
        post["responses"]["409"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/Problem"
    );
    assert!(strings(&spec["components"]["schemas"]["MailActionKind"]["enum"]).contains("read"));
    for (path, method, id, schema) in [
        (
            "/api/actions/{id}/undo",
            "post",
            "postActionsByIdUndo",
            Some("MailActionUndoRequest"),
        ),
        (
            "/api/triage",
            "post",
            "postTriage",
            Some("MailTriagePreviewRequest"),
        ),
        ("/api/triage/{id}", "get", "getTriageById", None),
        (
            "/api/triage/{id}/batches",
            "post",
            "postTriageByIdBatches",
            Some("MailTriageExecuteRequest"),
        ),
    ] {
        let op = &paths[path][method];
        assert_eq!(op["operationId"], id);
        if let Some(schema) = schema {
            assert_eq!(
                op["requestBody"]["content"]["application/json"]["schema"]["$ref"],
                format!("#/components/schemas/{schema}")
            );
        }
    }
}

#[tokio::test]
async fn journaled_archive_waits_for_the_sync_lock_and_can_be_undone_immediately() {
    let (app, owner, _, peer, db) = setup().await;
    seed(&db, 21, 10, None).await;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(app.path().join(format!("users/{}/imap-1.lock", owner.id)))
        .unwrap();
    lock.lock().unwrap();

    let payload = action(21, "archive");
    let running: Value = response(
        app.mutation(Method::POST, ACTIONS, Some(&owner))
            .timeout(Duration::from_secs(15))
            .json(&payload),
        200,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(running["state"], "running");
    assert_eq!(running["changes"], json!([]));
    assert_eq!(
        app.write(Method::POST, ACTIONS, Some(&owner), payload, 200)
            .await,
        running
    );

    let archive = peer.expect(moves("INBOX", 42, 10, "Archive", 47, Some(99)));
    drop(lock);
    finished(archive).await;
    let id = string(&running["id"]);
    let path = format!("{ACTIONS}/{id}");
    let archived = eventually("completed archive", Duration::from_secs(5), || async {
        let result = app.get(&path, Some(&owner), 200).await;
        (result["state"] != "running").then_some(result)
    })
    .await;
    assert_eq!(archived["state"], "done");
    assert_eq!(archived["changes"][0]["after"]["folder"], "Archive");

    let undone = submit(
        &app,
        &owner,
        &peer,
        &format!("{path}/undo"),
        json!({"requestId":Uuid::new_v4().to_string()}),
        moves("Archive", 47, 99, "INBOX", 42, Some(11)),
        200,
    )
    .await;
    assert_eq!(undone["state"], "done");
    assert_eq!(undone["undoOf"], id);
    assert_eq!(undone["changes"][0]["after"]["folder"], "INBOX");
}

#[tokio::test]
async fn mail_actions_flags_move_and_interrupted_http_recovery() {
    let (mut app, owner, other, peer, db) = setup().await;
    contract(&app.get("/openapi.json", None, 200).await);
    app.get(ACTIONS, None, 401).await;
    seed(&db, 21, 10, None).await;
    let read = action(21, "read");
    let result = submit(
        &app,
        &owner,
        &peer,
        ACTIONS,
        read.clone(),
        vec![
            select("INBOX", 42),
            fetch(10, FLAGS),
            accepted(r"UID STORE 10 +FLAGS.SILENT (\Seen)"),
            fetch(10, r"\Answered \Seen private-keyword"),
        ],
        200,
    )
    .await;
    assert_eq!(result["state"], "done");
    assert_eq!(
        result["changes"][0]["after"]["flags"],
        json!([r"\Answered", r"\Seen", "private-keyword"])
    );
    let read_ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM placements WHERE seen=1 AND answered=1")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(read_ids, [21]);
    assert_eq!(
        app.write(Method::POST, ACTIONS, Some(&owner), read.clone(), 200)
            .await,
        result
    );
    let mut conflicting = read.clone();
    conflicting["action"] = json!("unread");
    app.write(Method::POST, ACTIONS, Some(&owner), conflicting, 409)
        .await;
    app.write(Method::POST, ACTIONS, Some(&other), read, 404)
        .await;
    app.get(
        &format!("{ACTIONS}/{}", string(&result["id"])),
        Some(&other),
        404,
    )
    .await;
    assert_eq!(
        app.get(ACTIONS, Some(&other), 200).await,
        json!({"actions":[]})
    );
    for (name, command, before, after) in [
        (
            "flag",
            r"+FLAGS.SILENT (\Flagged)",
            r"\Answered \Seen",
            r"\Answered \Flagged \Seen",
        ),
        (
            "unread",
            r"-FLAGS.SILENT (\Seen)",
            r"\Answered \Flagged \Seen",
            r"\Answered \Flagged",
        ),
        (
            "unflag",
            r"-FLAGS.SILENT (\Flagged)",
            r"\Answered \Flagged",
            r"\Answered",
        ),
    ] {
        let flags = format!("{after} private-keyword");
        let result = submit(
            &app,
            &owner,
            &peer,
            ACTIONS,
            action(21, name),
            vec![
                select("INBOX", 42),
                fetch(10, &format!("{before} private-keyword")),
                accepted(format!("UID STORE 10 {command}")),
                fetch(10, &flags),
            ],
            200,
        )
        .await;
        assert_eq!(result["state"], "done");
        assert_eq!(
            result["changes"][0]["after"]["flags"],
            json!(flags.split_whitespace().collect::<Vec<_>>())
        );
    }
    for (kind, source, generation, uid, target, target_generation, new) in [
        ("archive", "INBOX", 42, 10, "Archive", 47, 54),
        ("trash", "Archive", 47, 54, "Trash", 48, 64),
        ("junk", "Trash", 48, 64, "Junk", 49, 74),
        ("not-junk", "Junk", 49, 74, "INBOX", 42, 84),
        ("move", "INBOX", 42, 84, "Projects", 50, 94),
    ] {
        let mut body = action(21, kind);
        if kind == "move" {
            body["folder"] = json!(target);
        }
        let result = submit(
            &app,
            &owner,
            &peer,
            ACTIONS,
            body,
            moves(
                source,
                generation,
                uid,
                target,
                target_generation,
                Some(new),
            ),
            200,
        )
        .await;
        assert_eq!(result["state"], "done");
        assert_eq!(result["changes"][0]["after"]["uid"], new);
        assert_eq!(
            result["changes"][0]["after"]["uidValidity"],
            target_generation
        );
        assert_eq!(result["changes"][0]["after"]["folder"], target);
        assert_eq!(
            app.get(
                &format!("{ACTIONS}/{}", string(&result["id"])),
                Some(&owner),
                200
            )
            .await,
            result
        );
    }
    let lost_body = action(21, "trash");
    let lost = submit(
        &app,
        &owner,
        &peer,
        ACTIONS,
        lost_body.clone(),
        moves("Projects", 50, 94, "Trash", 48, None),
        200,
    )
    .await;
    assert_eq!(lost["state"], "uncertain");
    assert_eq!(lost["failures"][0]["status"], "uncertain");
    assert_eq!(lost["changes"], json!([]));
    let uid: i64 = sqlx::query_scalar("SELECT uid FROM placements WHERE id=21")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(uid, 94);
    app.stop().await;
    app.start("--http-only").await;
    assert_eq!(
        app.write(Method::POST, ACTIONS, Some(&owner), lost_body.clone(), 200)
            .await,
        lost
    );
    assert_eq!(
        app.get(
            &format!("{ACTIONS}/{}", string(&lost["id"])),
            Some(&owner),
            200
        )
        .await,
        lost
    );
    app.write(
        Method::POST,
        ACTIONS,
        Some(&owner),
        action(21, "trash"),
        409,
    )
    .await;
    assert_eq!(
        app.get(&format!("{ACTIONS}?limit=2"), Some(&owner), 200)
            .await["actions"][0]["id"],
        lost["id"]
    );
    for path in [format!("{ACTIONS}?limit=101"), format!("{ACTIONS}/invalid")] {
        app.get(&path, Some(&owner), 400).await;
    }
    app.write(
        Method::POST,
        ACTIONS,
        Some(&owner),
        json!({"password":"fixture"}),
        400,
    )
    .await;

    seed(&db, 22, 11, None).await;
    let pause = Arc::new(ListPause::default());
    let mut steps = moves("INBOX", 42, 11, "Archive", 47, None);
    steps.last_mut().unwrap().pause = Some(pause.clone());
    let done = peer.expect(steps);
    let body = action(22, "archive");
    let request = app
        .mutation(Method::POST, ACTIONS, Some(&owner))
        .json(&body);
    let active = tokio::spawn(request.send());
    timeout(Duration::from_secs(5), pause.entered.notified())
        .await
        .unwrap();
    let (record, phase): (String, String) = sqlx::query_as(
        "SELECT a.id,i.state FROM actions a
        JOIN action_items i ON i.action_id=a.id WHERE a.request_id=?",
    )
    .bind(string(&body["requestId"]))
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(phase, "writing");
    app.stop().await;
    pause.release.notify_one();
    finished(done).await;
    assert!(active.await.unwrap().is_err());
    app.start("--http-only").await;
    sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
        .bind(&record)
        .execute(&db)
        .await
        .unwrap();
    let recovered = app
        .get(&format!("{ACTIONS}/{record}"), Some(&owner), 200)
        .await;
    assert_eq!(recovered["state"], "uncertain");
    assert_eq!(recovered["failures"][0]["placementId"], 22);
    assert_eq!(
        app.write(Method::POST, ACTIONS, Some(&owner), body, 200)
            .await,
        recovered
    );
    app.write(
        Method::POST,
        ACTIONS,
        Some(&owner),
        action(22, "archive"),
        409,
    )
    .await;
}

const LIST: &str = r#"LIST "" "*" RETURN (SPECIAL-USE)"#;
const WORK: (&str, &str) = ("Work", "");
const WORK_CHILD: (&str, &str) = ("Work/Caf&AOk- &- docs", "");
const PROJECTS: (&str, &str) = ("Projects", "");
const PROJECTS_CHILD: (&str, &str) = ("Projects/Caf&AOk- &- docs", "");

fn folder_capabilities() -> Step {
    reply(
        "CAPABILITY",
        "* CAPABILITY IMAP4rev1 MOVE UIDPLUS SPECIAL-USE\r\n{tag} OK capabilities\r\n",
    )
}

pub(crate) fn listed(folders: &[(&str, &str)]) -> Vec<Step> {
    let inventory: String = [("INBOX", ""), ("Bucket", r"\Trash")]
        .iter()
        .chain(folders)
        .map(|(name, flags)| format!("* LIST ({flags}) \"/\" \"{name}\"\r\n"))
        .collect();
    vec![
        folder_capabilities(),
        reply(LIST, format!("{inventory}{{tag}} OK done\r\n")),
    ]
}

#[tokio::test]
async fn mail_action_conditional_undo_fences_remote_and_local_revisions() {
    let (mut app, owner, other, peer, db) = setup().await;
    seed(&db, 31, 31, None).await;
    let read = action(31, "read");
    let original = submit(
        &app,
        &owner,
        &peer,
        ACTIONS,
        read.clone(),
        vec![
            select("INBOX", 42),
            fetch(31, FLAGS),
            accepted(r"UID STORE 31 +FLAGS.SILENT (\Seen)"),
            fetch(31, r"\Answered \Seen private-keyword"),
        ],
        200,
    )
    .await;
    let path = format!("{ACTIONS}/{}", string(&original["id"]));
    let undo = format!("{path}/undo");
    let request = || json!({"requestId":Uuid::new_v4().to_string()});
    app.write(Method::POST, &undo, Some(&other), request(), 404)
        .await;
    app.write(
        Method::POST,
        &undo,
        Some(&owner),
        json!({"requestId":read["requestId"]}),
        409,
    )
    .await;
    let script = |accepted: bool| {
        let mut steps = vec![
            reply(
                r#"SELECT "INBOX" (CONDSTORE)"#,
                "* OK [UIDVALIDITY 42] selected\r\n* OK [HIGHESTMODSEQ 50] known\r\n{tag} OK [READ-WRITE] selected\r\n",
            ),
            reply(
                "UID FETCH 31 (UID FLAGS MODSEQ)",
                "* 1 FETCH (UID 31 FLAGS (\\Answered \\Seen private-keyword) MODSEQ (50))\r\n{tag} OK fetched\r\n",
            ),
            reply(
                r"UID STORE 31 (UNCHANGEDSINCE 50) -FLAGS.SILENT (\Seen)",
                if accepted {
                    "{tag} OK flag restored\r\n"
                } else {
                    "{tag} OK [MODIFIED 31] changed\r\n"
                },
            ),
        ];
        if accepted {
            steps.push(fetch(31, FLAGS));
        }
        steps
    };
    for (accepted, state) in [(false, "failed"), (true, "done")] {
        let body = request();
        let result = submit(
            &app,
            &owner,
            &peer,
            &undo,
            body.clone(),
            script(accepted),
            200,
        )
        .await;
        assert_eq!(result["state"], state);
        assert_eq!(result["undoOf"], original["id"]);
        assert_eq!(
            app.write(Method::POST, &undo, Some(&owner), body, 200)
                .await,
            result
        );
        let source = app.get(&path, Some(&owner), 200).await;
        if accepted {
            assert_eq!(
                result["changes"][0]["after"]["flags"],
                json!([r"\Answered", "private-keyword"])
            );
            assert_eq!(source["undoneBy"], result["id"]);
            let history = app.get(ACTIONS, Some(&owner), 200).await;
            assert_eq!(history["actions"][0]["undoOf"], original["id"]);
            assert_eq!(history["actions"][0]["kind"], "unread");
        } else {
            assert!(source["undoneBy"].is_null());
        }
    }
    for id in [32, 33, 34] {
        seed(&db, id, id, None).await;
        let result = submit(
            &app,
            &owner,
            &peer,
            ACTIONS,
            action(id, "archive"),
            moves("INBOX", 42, id, "Archive", 47, Some(id + 100)),
            200,
        )
        .await;
        let path = format!("{ACTIONS}/{}", string(&result["id"]));
        let undo = format!("{path}/undo");
        if id == 33 {
            for value in [true, false] {
                sqlx::query("UPDATE placements SET flagged=? WHERE id=?")
                    .bind(value)
                    .bind(id)
                    .execute(&db)
                    .await
                    .unwrap();
            }
            app.write(Method::POST, &undo, Some(&owner), request(), 409)
                .await;
            continue;
        }
        let body = request();
        let restored = submit(
            &app,
            &owner,
            &peer,
            &undo,
            body.clone(),
            moves(
                "Archive",
                47,
                id + 100,
                "INBOX",
                42,
                (id == 32).then_some(id + 200),
            ),
            200,
        )
        .await;
        if id == 32 {
            assert_eq!(restored["state"], "done");
            assert_eq!(restored["changes"][0]["after"]["uid"], id + 200);
        } else {
            assert_eq!(restored["state"], "uncertain");
            assert_eq!(restored["undoOf"], result["id"]);
            app.stop().await;
            app.start("--http-only").await;
            for body in [body, request()] {
                assert_eq!(
                    app.write(Method::POST, &undo, Some(&owner), body, 200)
                        .await,
                    restored
                );
            }
            assert!(app.get(&path, Some(&owner), 200).await["undoneBy"].is_null());
        }
    }
}

#[tokio::test]
async fn mail_triage_freezes_day_batches_and_recovers_interrupted_writes() {
    let (mut app, owner, other, peer, db) = setup().await;
    for id in 300..402 {
        seed(&db, id, id, Some("2026-03-28T23:00:00Z")).await;
    }
    seed(&db, 402, 402, Some("2026-03-28T22:59:59Z")).await;
    seed(&db, 403, 403, Some("2026-03-29T22:00:00Z")).await;
    sqlx::query("UPDATE placements SET flagged=1 WHERE id=401")
        .execute(&db)
        .await
        .unwrap();
    let preview = TRIAGE.to_owned();
    let body = json!({"day":"2026-03-29","mailAccountId":1});
    let expired = app
        .write(Method::POST, &preview, Some(&owner), body.clone(), 200)
        .await;
    sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
        .bind(string(&expired["id"]))
        .execute(&db)
        .await
        .unwrap();
    let path = format!("{TRIAGE}/{}", string(&expired["id"]));
    assert_eq!(app.get(&path, Some(&owner), 200).await["expired"], true);
    app.write(
        Method::POST,
        &format!("{path}/batches"),
        Some(&owner),
        json!({"batch":1}),
        410,
    )
    .await;
    let frozen = app
        .write(Method::POST, &preview, Some(&owner), body.clone(), 200)
        .await;
    for (key, value) in crate::openapi::members(
        &json!({"eligible":101,"pinned":1,"unavailable":0,"nextBatch":1,"confirmed":false}),
    ) {
        assert_eq!(&frozen[key], value);
    }
    assert_eq!(
        elements(&frozen["batches"])
            .iter()
            .map(|batch| batch["size"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [100, 1]
    );
    // In UTC the same day holds only the copy sent at 22:00 UTC.
    let utc = app
        .write(
            Method::POST,
            &preview,
            Some(&owner),
            json!({"day":"2026-03-29","mailAccountId":1,"timeZone":"UTC"}),
            200,
        )
        .await;
    assert_eq!(
        [&utc["eligible"], &utc["pinned"], &utc["scope"]["timeZone"]],
        [&json!(1), &json!(0), &json!("UTC")]
    );
    app.write(
        Method::POST,
        &preview,
        Some(&owner),
        json!({"day":"2026-03-29","timeZone":"Fixture/Nowhere"}),
        400,
    )
    .await;
    let path = format!("{TRIAGE}/{}", string(&frozen["id"]));
    let execute = format!("{path}/batches");
    app.get(&path, Some(&other), 404).await;
    app.write(
        Method::POST,
        &execute,
        Some(&other),
        json!({"batch":1}),
        404,
    )
    .await;
    app.write(
        Method::POST,
        &execute,
        Some(&owner),
        json!({"batch":2}),
        409,
    )
    .await;
    seed(&db, 404, 404, Some("2026-03-29T15:00:00Z")).await;
    sqlx::query("UPDATE placements SET seen=1 WHERE id BETWEEN 301 AND 398")
        .execute(&db)
        .await
        .unwrap();
    let mut steps = moves("INBOX", 42, 400, "Archive", 47, Some(1450));
    steps[3] = fetch(400, "");
    steps.extend([
        status("Archive", 47),
        select("INBOX", 42),
        fetch(399, r"\Flagged"),
    ]);
    let first = submit(
        &app,
        &owner,
        &peer,
        &execute,
        json!({"batch":1}),
        steps,
        200,
    )
    .await;
    for (key, value) in crate::openapi::members(
        &json!({"confirmed":true,"nextBatch":2,"archived":1,"skipped":99,"remaining":1}),
    ) {
        assert_eq!(&first[key], value);
    }
    assert_eq!(elements(&first["undoActionIds"]).len(), 1);
    assert_eq!(
        app.write(
            Method::POST,
            &execute,
            Some(&owner),
            json!({"batch":1}),
            200
        )
        .await,
        first
    );
    let pause = Arc::new(ListPause::default());
    let mut steps = moves("INBOX", 42, 300, "Archive", 47, None);
    steps[3] = fetch(300, "");
    steps.last_mut().unwrap().pause = Some(pause.clone());
    let done = peer.expect(steps);
    let request = tokio::spawn(
        app.mutation(Method::POST, &execute, Some(&owner))
            .json(&json!({"batch":2}))
            .send(),
    );
    timeout(Duration::from_secs(5), pause.entered.notified())
        .await
        .unwrap();
    let (id,phase):(String,String)=sqlx::query_as("SELECT i.action_id,i.state FROM actions t JOIN action_items i ON i.action_id=t.payload->>'$.batches[1].actionId' WHERE t.id=?")
        .bind(string(&frozen["id"])).fetch_one(&db).await.unwrap();
    assert_eq!(phase, "writing");
    let waiting = app
        .write(
            Method::POST,
            &execute,
            Some(&owner),
            json!({"batch":2}),
            200,
        )
        .await;
    assert_eq!(waiting["nextBatch"], 2);
    assert_eq!(waiting["uncertain"], 0);
    app.stop().await;
    pause.release.notify_one();
    finished(done).await;
    assert!(request.await.unwrap().is_err());
    app.start("--http-only").await;
    sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    let resumed = app
        .write(
            Method::POST,
            &execute,
            Some(&owner),
            json!({"batch":2}),
            200,
        )
        .await;
    for (key, value) in
        crate::openapi::members(&json!({"uncertain":1,"archived":1,"remaining":0,"nextBatch":null}))
    {
        assert_eq!(&resumed[key], value);
    }
    assert_eq!(resumed["batches"][1]["actionId"], id);
    assert_eq!(app.get(&path, Some(&owner), 200).await, resumed);
    let moved: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM placements WHERE folder_id=2 AND id>=300")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(moved, [400]);
    for id in 450..=452 {
        seed(&db, id, id, Some("2026-03-30T12:00:00Z")).await;
    }
    sqlx::raw_sql(r#"UPDATE placements SET junk=1,keywords='["$Junk"]' WHERE id=452;
        INSERT INTO tags(id,name,color,description,bundle) VALUES(50,'Lowest bundle','#123456','Fixture',1),(51,'Second bundle','#123456','Fixture',1);
        INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(1450,50,'manual','accepted'),
        (1450,51,'manual','accepted'),(1451,50,'ai','suggested'),(1452,50,'manual','accepted');"#)
        .execute(&db).await.unwrap();
    for (tag, eligible) in [(50, 1), (51, 0)] {
        let result = app
            .write(
                Method::POST,
                &preview,
                Some(&owner),
                json!({"day":"2026-03-30","mailAccountId":1,"bundleTagId":tag}),
                200,
            )
            .await;
        assert_eq!(result["eligible"], eligible);
    }
    let tagged = app
        .write(
            Method::POST,
            &preview,
            Some(&owner),
            json!({"day":"2026-03-30","mailAccountId":1,"tagId":50}),
            200,
        )
        .await;
    assert_eq!(tagged["eligible"], 1);
    sqlx::query("UPDATE message_tags SET state='rejected' WHERE message_id=1450 AND tag_id=50")
        .execute(&db)
        .await
        .unwrap();
    let stale = app
        .write(
            Method::POST,
            &format!("{TRIAGE}/{}/batches", string(&tagged["id"])),
            Some(&owner),
            json!({"batch":1}),
            200,
        )
        .await;
    assert_eq!(stale["archived"], 0);
    assert_eq!(stale["skipped"], 1);
    let changed = app
        .write(Method::POST, &preview, Some(&owner), body, 200)
        .await;
    assert!(changed["eligible"].as_i64().unwrap() > 0);
    sqlx::query("UPDATE folders SET role=NULL WHERE id=2")
        .execute(&db)
        .await
        .unwrap();
    let skipped = app
        .write(
            Method::POST,
            &format!("{TRIAGE}/{}/batches", string(&changed["id"])),
            Some(&owner),
            json!({"batch":1}),
            200,
        )
        .await;
    assert_eq!(skipped["archived"], 0);
    assert_eq!(skipped["skipped"], 100);
}

fn folder_op(kind: &str, path: &str) -> Value {
    {
        let mut input =
            json!({"path":path,"requestId":Uuid::new_v4().to_string(),"mailAccountId":1});
        if kind != "create" {
            input["action"] = json!(kind);
        }
        input
    }
}

fn folder_path(body: &Value) -> String {
    format!("/api/folder-operations/{}", string(&body["requestId"]))
}

async fn folder_fixture() -> (App, User, User, Scripted, SqlitePool) {
    let peer = Scripted::start("folder-fixture").await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (user, other) = app.users().await;
    app.get("/api/drafts", Some(&user), 200).await;
    let db = app.db(Some(&user)).await;
    seed_account(&app, &user, &db, &peer, 1, "folder-fixture").await;
    sqlx::raw_sql(
        "INSERT INTO folders(account_id,path,name,delimiter,role_override,uid_validity) VALUES
        (1,'Bucket','Bucket','/','trash',48),(1,'System/Sent','System/Sent','/','sent',46),
        (1,'System','System','/',NULL,NULL),(1,'Work','Work','/',NULL,44)",
    )
    .execute(&db)
    .await
    .unwrap();
    (app, user, other, peer, db)
}

async fn folders(
    app: &App,
    user: &User,
    peer: &Scripted,
    body: Value,
    script: Vec<Step>,
    status: u16,
) -> Value {
    if body.get("action").is_none() {
        return submit(app, user, peer, FOLDERS, body, script, status).await;
    }
    let db = app.db(Some(user)).await;
    let path = string(&body["path"]);
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO folders(account_id,path,name,delimiter) VALUES(1,?1,?1,'/')
        ON CONFLICT(account_id,path) DO UPDATE SET name=excluded.name RETURNING id",
    )
    .bind(path)
    .fetch_one(&db)
    .await
    .unwrap();
    let done = (!script.is_empty()).then(|| peer.expect(script));
    let key = string(&body["requestId"]);
    let result = if body["action"] == "rename" {
        app.write(
            Method::PATCH,
            &format!("{FOLDERS}/{id}"),
            Some(user),
            json!({"destination":body["destination"],"requestId":key}),
            status,
        )
        .await
    } else {
        response(
            app.mutation(
                Method::DELETE,
                &format!("{FOLDERS}/{id}?requestId={key}"),
                Some(user),
            ),
            status,
        )
        .await
        .json()
        .await
        .unwrap()
    };
    if let Some(done) = done {
        finished(done).await;
    }
    result
}

fn safe_move(folder: &str, uid: i64, validity: i64, trash_uid: i64) -> Vec<Step> {
    vec![
        select(folder, validity),
        status("Bucket", 48),
        move_uid(uid, "Bucket", 48, trash_uid),
        examine("Bucket", 48),
        search(&format!("UID {trash_uid}"), &[trash_uid]),
    ]
}

fn confirm_remove(
    folder: &str,
    validity: i64,
    trash_uid: i64,
    remaining: &[(&str, &str)],
) -> Vec<Step> {
    let mut steps = vec![
        status("Bucket", 48),
        examine("Bucket", 48),
        search(&format!("UID {trash_uid}"), &[trash_uid]),
        examine(folder, validity),
        search("ALL", &[]),
        accepted(format!("DELETE \"{folder}\"")),
    ];
    steps.extend(listed(remaining));
    steps
}

#[tokio::test]
async fn folder_crud_uses_confirmed_remote_writes_and_durable_results() {
    let (mut app, user, other, peer, db) = folder_fixture().await;
    app.write(Method::POST, FOLDERS, None, json!({}), 401).await;
    for (body, status) in [
        (folder_op("create", "inbox"), 409),
        (folder_op("create", "Unsafe\r\nNOOP"), 400),
    ] {
        app.write(Method::POST, FOLDERS, Some(&user), body, status)
            .await;
    }
    let mut bad = folder_op("delete", "Work");
    bad["destination"] = json!("Other");
    app.write(Method::POST, FOLDERS, Some(&user), bad, 400)
        .await;
    app.write(
        Method::POST,
        FOLDERS,
        Some(&other),
        folder_op("create", "Work"),
        404,
    )
    .await;
    let mut rename = folder_op("rename", "System");
    rename["destination"] = json!("Ordinary");
    folders(
        &app,
        &user,
        &peer,
        rename,
        listed(&[("System", r"\Noselect")]),
        409,
    )
    .await;
    folders(
        &app,
        &user,
        &peer,
        folder_op("delete", "Bucket"),
        listed(&[]),
        409,
    )
    .await;
    let mut rename = folder_op("rename", "Work");
    rename["destination"] = json!("Work/Nested");
    folders(&app, &user, &peer, rename, listed(&[WORK]), 409).await;
    folders(
        &app,
        &user,
        &peer,
        folder_op("create", "AgainstIncompleteList"),
        vec![
            folder_capabilities(),
            reply(
                LIST,
                "* LIST () \"/\" \"INBOX\"\r\n{tag} NO incomplete listing\r\n",
            ),
        ],
        502,
    )
    .await;
    let create = folder_op("create", "Work/Café & docs");
    let mut steps = listed(&[WORK]);
    steps.push(accepted(format!("CREATE \"{}\"", WORK_CHILD.0)));
    steps.extend(listed(&[WORK, WORK_CHILD]));
    let created = folders(&app, &user, &peer, create.clone(), steps, 200).await;
    assert_eq!(created["state"], "applied");
    assert_eq!(created["changedFolders"], 1);
    assert_eq!(
        app.get(&folder_path(&create), Some(&user), 200).await,
        created
    );
    assert_eq!(
        app.write(Method::POST, FOLDERS, Some(&user), create.clone(), 200)
            .await,
        created
    );
    app.get(&folder_path(&create), Some(&other), 404).await;
    let reused = create["requestId"].clone();
    let mut conflicting = create;
    conflicting["path"] = json!("Other");
    app.write(Method::POST, FOLDERS, Some(&user), conflicting, 409)
        .await;
    // The folder routes treat a request ID of another operation the same way.
    let bucket: i64 = sqlx::query_scalar("SELECT id FROM folders WHERE path='Bucket'")
        .fetch_one(&db)
        .await
        .unwrap();
    app.write(
        Method::PATCH,
        &format!("{FOLDERS}/{bucket}"),
        Some(&user),
        json!({"destination":"Elsewhere","requestId":reused}),
        409,
    )
    .await;
    response(
        app.mutation(
            Method::DELETE,
            &format!("{FOLDERS}/{bucket}?requestId={}", string(&reused)),
            Some(&user),
        ),
        409,
    )
    .await;
    assert_eq!(
        folders(
            &app,
            &user,
            &peer,
            folder_op("create", "Work/Café & docs"),
            listed(&[WORK, WORK_CHILD]),
            200
        )
        .await["state"],
        "unchanged"
    );
    let child: i64 = sqlx::query_scalar("SELECT id FROM folders WHERE path=?")
        .bind(WORK_CHILD.0)
        .fetch_one(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE folders SET uid_validity=45 WHERE id=?")
        .bind(child)
        .execute(&db)
        .await
        .unwrap();
    for stale in ["Work/Old", "Projects/Old"] {
        sqlx::query(
            "INSERT INTO folders(account_id,path,name,delimiter,selectable) VALUES(1,?,?,'/',1)",
        )
        .bind(stale)
        .bind(stale)
        .execute(&db)
        .await
        .unwrap();
    }
    let mut rename = folder_op("rename", "Work");
    rename["destination"] = json!("Projects");
    let mut steps = listed(&[WORK, WORK_CHILD]);
    steps.push(accepted(r#"RENAME "Work" "Projects""#));
    steps.extend(listed(&[PROJECTS, PROJECTS_CHILD]));
    steps.extend([examine("Projects", 44), examine(PROJECTS_CHILD.0, 45)]);
    let result = folders(&app, &user, &peer, rename, steps, 200).await;
    assert_eq!(result["state"], "applied");
    assert_eq!(result["changedFolders"], 2);
    let child_row: (i64, String, i64) =
        sqlx::query_as("SELECT id,name,uid_validity FROM folders WHERE path=?")
            .bind(PROJECTS_CHILD.0)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(child_row, (child, "Projects/Café & docs".into(), 45));
    let cache = || {
        sqlx::query_scalar::<_, String>("SELECT path FROM folders WHERE path LIKE 'Projects%' OR path LIKE 'Work%' ORDER BY path")
            .fetch_all(&db)
    };
    assert_eq!(cache().await.unwrap(), ["Projects", PROJECTS_CHILD.0]);

    let server = app.db(None).await;
    sqlx::query("DELETE FROM river_job WHERE kind='sync_imap'")
        .execute(&server)
        .await
        .unwrap();
    sqlx::raw_sql("INSERT INTO messages(id,identity,size) VALUES(100,'cached-child',3);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) SELECT 30,100,id,45,5 FROM folders WHERE name='Projects/Café & docs'").execute(&db).await.unwrap();
    let body = folder_op("delete", "Projects");
    let mut steps = listed(&[PROJECTS, PROJECTS_CHILD]);
    steps.extend([
        examine("Projects", 44),
        search("ALL", &[4]),
        examine(PROJECTS_CHILD.0, 45),
        search("ALL", &[5]),
        capabilities(),
        examine("Bucket", 48),
    ]);
    steps.extend(safe_move("Projects", 4, 44, 71));
    steps.extend(safe_move(PROJECTS_CHILD.0, 5, 45, 72));
    steps.extend(listed(&[PROJECTS, PROJECTS_CHILD]));
    steps.extend(confirm_remove(PROJECTS_CHILD.0, 45, 72, &[PROJECTS]));
    steps.extend(confirm_remove("Projects", 44, 71, &[]));
    let deleted = folders(&app, &user, &peer, body.clone(), steps, 200).await;
    assert_eq!(deleted["state"], "applied");
    assert_eq!(deleted["changedFolders"], 2);
    assert_eq!(deleted["movedMessages"], 2);
    assert!(cache().await.unwrap().is_empty());
    assert_eq!(
        sqlx::query_as::<_, (i64, i64, i64)>(
            "SELECT message_id,uid,revision FROM placements WHERE id=30"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        (100, 72, 1)
    );
    assert_eq!(
        app.get(&folder_path(&body), Some(&user), 200).await,
        deleted
    );
    let queued:i64=sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='sync_imap' AND json_extract(args,'$.service_id')=1").fetch_one(&server).await.unwrap();
    assert_eq!(queued, 1);

    let body = folder_op("delete", "Uncertain");
    let mut steps = listed(&[("Uncertain", "")]);
    steps.extend([
        examine("Uncertain", 50),
        search("ALL", &[3]),
        capabilities(),
        examine("Bucket", 48),
        select("Uncertain", 50),
        status("Bucket", 48),
        accepted(r#"UID MOVE 3 "Bucket""#),
    ]);
    let uncertain = folders(&app, &user, &peer, body.clone(), steps, 200).await;
    assert_eq!(uncertain["state"], "uncertain");
    assert_eq!(uncertain["movedMessages"], 0);
    assert_eq!(uncertain["changedFolders"], 0);
    assert_eq!(
        app.get(&folder_path(&body), Some(&user), 200).await,
        uncertain
    );
    assert_eq!(
        folders(&app, &user, &peer, body, vec![], 200).await,
        uncertain
    );
    folders(
        &app,
        &user,
        &peer,
        folder_op("delete", "Uncertain"),
        listed(&[("Uncertain", "")]),
        409,
    )
    .await;
    sqlx::query(
        "INSERT INTO folders(account_id,path,name,delimiter,selectable,uid_validity)
        VALUES(1,'ValidityChanged','ValidityChanged','/',1,50)",
    )
    .execute(&db)
    .await
    .unwrap();
    let mut steps = listed(&[("ValidityChanged", "")]);
    steps.push(examine("ValidityChanged", 51));
    let fenced = folders(
        &app,
        &user,
        &peer,
        folder_op("delete", "ValidityChanged"),
        steps,
        200,
    )
    .await;
    assert_eq!(fenced["state"], "failed");
    assert_eq!(fenced["changedFolders"], 0);
    let mut steps = listed(&[("WrongTrashEpoch", "")]);
    steps.extend([
        examine("WrongTrashEpoch", 52),
        search("ALL", &[3]),
        capabilities(),
        examine("Bucket", 48),
        select("WrongTrashEpoch", 52),
        status("Bucket", 48),
        move_uid(3, "Bucket", 49, 73),
    ]);
    let fenced = folders(
        &app,
        &user,
        &peer,
        folder_op("delete", "WrongTrashEpoch"),
        steps,
        200,
    )
    .await;
    assert_eq!(fenced["state"], "uncertain");
    assert_eq!(fenced["movedMessages"], 0);
    let mut steps = listed(&[("NewMail", "")]);
    steps.extend([
        examine("NewMail", 51),
        search("ALL", &[3]),
        capabilities(),
        examine("Bucket", 48),
    ]);
    steps.extend(safe_move("NewMail", 3, 51, 73));
    steps.extend(listed(&[("NewMail", "")]));
    steps.extend([
        status("Bucket", 48),
        examine("Bucket", 48),
        search("UID 73", &[73]),
        examine("NewMail", 51),
        search("ALL", &[4]),
    ]);
    let partial = folders(
        &app,
        &user,
        &peer,
        folder_op("delete", "NewMail"),
        steps,
        200,
    )
    .await;
    assert_eq!(partial["state"], "partial");
    assert_eq!(partial["movedMessages"], 1);
    assert_eq!(partial["changedFolders"], 0);
    let interrupted = folder_op("create", "Interrupted");
    let mut steps = listed(&[]);
    steps.push(disconnect(r#"CREATE "Interrupted""#));
    let dropped = folders(&app, &user, &peer, interrupted.clone(), steps, 200).await;
    assert_eq!(dropped["state"], "uncertain");
    let running = folder_op("create", "LostWorker");
    sqlx::query("INSERT INTO actions(id,request_id,type,payload,state,created_at,expires_at) VALUES(?1,?1,'folder',json_object('accountId',1,'generation',1,'request',json(?2)),'running',unixepoch(),unixepoch()+210)")
        .bind(string(&running["requestId"])).bind(r#"{"action":"create","path":"LostWorker"}"#).execute(&db).await.unwrap();
    app.stop().await;
    app.start("--http-only").await;
    assert_eq!(
        app.get(&folder_path(&interrupted), Some(&user), 200).await,
        dropped
    );
    assert_eq!(
        app.write(Method::POST, FOLDERS, Some(&user), interrupted, 200)
            .await,
        dropped
    );
    let recovered = app.get(&folder_path(&running), Some(&user), 200).await;
    assert_eq!(recovered["state"], "uncertain");
    assert_eq!(
        app.write(Method::POST, FOLDERS, Some(&user), running, 200)
            .await,
        recovered
    );
}

#[tokio::test]
async fn folder_operations_rate_limit() {
    let (app, user, _other, _peer, _db) = folder_fixture().await;
    let mut statuses = Vec::new();
    for _ in 0..31 {
        let reply = app
            .mutation(Method::POST, FOLDERS, Some(&user))
            .json(&folder_op("create", "INBOX"))
            .send()
            .await
            .unwrap();
        statuses.push(reply.status().as_u16());
    }
    assert!(statuses.contains(&409));
    assert_eq!(statuses.last(), Some(&429));
}

#[tokio::test]
async fn malformed_mail_paths_and_queries_answer_with_problems() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, _) = app.users().await;
    let key = Uuid::new_v4().to_string();
    for (method, path, body) in [
        (Method::GET, format!("{ACTIONS}?limit=many"), None),
        (Method::GET, format!("{ACTIONS}/%FF"), None),
        (
            Method::POST,
            format!("{ACTIONS}/%FF/undo"),
            Some(json!({"requestId":key})),
        ),
        (
            Method::GET,
            format!("{ACTIONS}/{key}/transfers/first"),
            None,
        ),
        (Method::GET, format!("{TRIAGE}/%FF"), None),
        (
            Method::POST,
            format!("{TRIAGE}/%FF/batches"),
            Some(json!({"batch":1})),
        ),
        (
            Method::PATCH,
            format!("{FOLDERS}/first"),
            Some(json!({"destination":"Other","requestId":key})),
        ),
        (Method::DELETE, format!("{FOLDERS}/1"), None),
        (Method::GET, "/api/folder-operations/%FF".to_owned(), None),
    ] {
        let mut request = app.mutation(method.clone(), &path, Some(&owner));
        if let Some(body) = body {
            request = request.json(&body);
        }
        let problem = response(request, 400).await.text().await.unwrap();
        let problem: Value =
            serde_json::from_str(&problem).unwrap_or_else(|_| panic!("{method} {path}: {problem}"));
        assert!(problem["message"].is_string(), "{method} {path}: {problem}");
    }
}

#[tokio::test]
async fn mail_action_rate_limit_is_per_user() {
    let (app, user, other, _peer, _db) = setup().await;
    // An empty selection is refused after it counts against the limit.
    let empty =
        || json!({"action":"archive","placementIds":[],"requestId":Uuid::new_v4().to_string()});
    let mut statuses = Vec::new();
    for _ in 0..181 {
        let reply = app
            .mutation(Method::POST, ACTIONS, Some(&user))
            .json(&empty())
            .send()
            .await
            .unwrap();
        statuses.push(reply.status().as_u16());
    }
    assert!(!statuses[..180].contains(&429));
    assert_eq!(statuses.last(), Some(&429));
    // Another user from the same address keeps their own allowance.
    let reply = app
        .mutation(Method::POST, ACTIONS, Some(&other))
        .json(&empty())
        .send()
        .await
        .unwrap();
    assert_ne!(reply.status().as_u16(), 429);
}
