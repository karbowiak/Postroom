use std::{
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

use reqwest::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    imap_fixture::ListPause,
    imap_http::provider_env,
    scripted_imap::{
        Scripted, Step, append, capabilities, disconnect, examine, finished, move_uid, reply,
        search, select, status,
    },
    support::{App, User, string},
};

const ACTIONS: &str = "/api/actions";
const MIME: &str = "From: sender@example.test\r\nTo: recipient@example.test\r\nMessage-ID: <transferred@example.test>\r\nSubject: Transfer fixture\r\n\r\nSynthetic body\r\n";
const DATE: &str = "07-Dec-2026 10:11:12 +0000";
const PORTABLE: &str = r"\Answered \Seen";
const LOCAL_FLAGS: &str = r"\Answered \Seen fixture-keyword";

type TransferScripts = (Option<Vec<Step>>, Option<Vec<Step>>);

struct Fixture {
    app: App,
    source: Scripted,
    destination: Scripted,
    user: User,
    other: User,
    db: SqlitePool,
}

impl Fixture {
    async fn start() -> Self {
        let mut app = App::new();
        provider_env(&mut app);
        app.start("--http-only").await;
        let (user, other) = app.users().await;
        let (source, destination) =
            tokio::join!(Scripted::start("source"), Scripted::start("destination"));
        app.get("/api/drafts", Some(&user), 200).await;
        let db = app.db(Some(&user)).await;
        crate::mail_mutations::seed_account(&app, &user, &db, &source, 1, "source").await;
        crate::mail_mutations::seed_account(&app, &user, &db, &destination, 2, "destination").await;
        sqlx::raw_sql(
            "UPDATE accounts SET generation=7 WHERE id=2;
            INSERT INTO folders(id, account_id, path, name, selectable, role, uid_validity)
            VALUES(1,1,'INBOX','INBOX',1,'inbox',42),(2,1,'Trash','Trash',1,'trash',48),
                (3,2,'Projects','Projects',1,NULL,57),(4,2,'Trash','Trash',1,'trash',59);",
        )
        .execute(&db)
        .await
        .unwrap();
        Self {
            app,
            source,
            destination,
            user,
            other,
            db,
        }
    }

    async fn message(&self, id: i64, uid: i64) {
        let logical:i64=sqlx::query_scalar("INSERT INTO messages(identity,size) VALUES(?,?) ON CONFLICT(identity) DO UPDATE SET size=excluded.size RETURNING id")
            .bind(data_encoding::HEXLOWER.encode(&Sha256::digest(MIME))).bind(MIME.len() as i64).fetch_one(&self.db).await.unwrap();
        sqlx::query(
            "INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(?,?,1,42,?)",
        )
        .bind(id)
        .bind(logical)
        .bind(uid)
        .execute(&self.db)
        .await
        .unwrap();
    }

    async fn request(&self, path: &str, scripts: TransferScripts, body: Option<Value>) -> Value {
        let tasks = self.peers(scripts);
        let result = if let Some(body) = body {
            self.app
                .write(Method::POST, path, Some(&self.user), body, 200)
                .await
        } else {
            self.app.get(path, Some(&self.user), 200).await
        };
        for done in tasks {
            finished(done).await;
        }
        result
    }

    fn peers(
        &self,
        (source, destination): TransferScripts,
    ) -> Vec<tokio::sync::oneshot::Receiver<()>> {
        [(source, &self.source), (destination, &self.destination)]
            .into_iter()
            .filter_map(|(steps, peer)| steps.map(|steps| peer.expect(steps)))
            .collect()
    }

    async fn location(&self, id: i64) -> (i64, i64, i64, i64) {
        sqlx::query_as("SELECT f.account_id,p.folder_id,p.uid_validity,p.uid FROM placements p JOIN folders f ON f.id=p.folder_id WHERE p.id=?")
            .bind(id)
            .fetch_one(&self.db)
            .await
            .unwrap()
    }

    async fn phase(&self, id: &str) -> String {
        sqlx::query_scalar("SELECT detail->>'phase' FROM action_items WHERE action_id=?")
            .bind(id)
            .fetch_one(&self.db)
            .await
            .unwrap()
    }
}

fn raw(uid: i64, flags: &str, wire: &str) -> Step {
    reply(
        format!("UID FETCH {uid} (UID FLAGS RFC822.SIZE INTERNALDATE BODY.PEEK[]<0.10485761>)"),
        format!(
            "* 1 FETCH (UID {uid} FLAGS ({flags}) RFC822.SIZE {} INTERNALDATE \"{DATE}\" BODY[]<0> {{{}}}\r\n{wire})\r\n{{tag}} OK fetched\r\n",
            wire.len(),
            wire.len()
        ),
    )
}

fn source_ready(uid: i64) -> Vec<Step> {
    vec![
        capabilities(),
        status("Trash", 48),
        select("INBOX", 42),
        raw(uid, LOCAL_FLAGS, MIME),
    ]
}

fn copy_ready() -> Vec<Step> {
    vec![
        reply(
            "CAPABILITY",
            "* CAPABILITY IMAP4rev1 UIDPLUS\r\n{tag} OK capabilities\r\n",
        ),
        select("Projects", 57),
    ]
}

fn copy(response: Option<&str>) -> Step {
    append(
        format!(
            "APPEND \"Projects\" ({PORTABLE}) \"{DATE}\" {{{}}}",
            MIME.len()
        ),
        MIME.as_bytes().to_vec(),
        response.map(str::to_owned),
    )
}

fn request(id: i64) -> Value {
    json!({"action":"move","placementIds":[id],"requestId":Uuid::new_v4().to_string(),"folder":"Projects","mailAccountId":2})
}

fn undo() -> Value {
    json!({"requestId":Uuid::new_v4().to_string()})
}

#[tokio::test]
async fn cross_account_transfer_verifies_mime_before_moving_and_during_undo() {
    let fixture = Fixture::start().await;
    let spec = fixture.app.get("/openapi.json", None, 200).await;
    let review = &spec["paths"]["/api/actions/{id}/transfers/{placement_id}"]["get"];
    assert_eq!(review["operationId"], "getActionsByIdTransfersById");
    assert_eq!(review["security"], json!([{"session":[]}]));
    assert_eq!(
        review["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/TransferReview"
    );
    fixture.message(10, 10).await;
    let body = request(10);
    let confirmed = Arc::new(AtomicBool::new(false));
    let mut verified = raw(70, PORTABLE, MIME);
    verified.record_reply = Some(confirmed.clone());
    let mut preserve = move_uid(10, "Trash", 48, 50);
    preserve.requires_reply = Some(confirmed);
    let mut source = source_ready(10);
    source.extend([
        status("Trash", 48),
        raw(10, LOCAL_FLAGS, MIME),
        preserve,
        select("Trash", 48),
        raw(50, LOCAL_FLAGS, MIME),
    ]);
    let mut destination = copy_ready();
    destination.extend([
        copy(Some("{tag} OK [APPENDUID 57 70] stored\r\n")),
        verified,
    ]);
    let moved = fixture
        .request(
            ACTIONS,
            (Some(source), Some(destination)),
            Some(body.clone()),
        )
        .await;
    assert_eq!(moved["state"], "done", "{moved}");
    let change = &moved["changes"][0];
    assert_eq!(change["before"]["mailAccountId"], 1);
    assert_eq!(change["after"]["mailAccountId"], 2);
    assert_eq!(
        change["after"]["flags"],
        json!(PORTABLE.split_whitespace().collect::<Vec<_>>())
    );
    assert_eq!(fixture.location(10).await, (2, 3, 57, 70));
    let copies = || {
        sqlx::query_as::<_, (i64, i64, bool)>(
            "SELECT folder_id,uid,seen FROM placements
         WHERE message_id=(SELECT message_id FROM placements WHERE id=10) ORDER BY folder_id",
        )
        .fetch_all(&fixture.db)
    };
    assert_eq!(copies().await.unwrap(), [(2, 50, true), (3, 70, true)]);
    let id = string(&moved["id"]);
    assert_eq!(fixture.phase(id).await, "source-preserved");
    let imported:Vec<i64>=sqlx::query_scalar("SELECT imported FROM reporter_observations WHERE account_id=2 AND generation=7 AND digest=?")
        .bind(data_encoding::HEXLOWER.encode(&Sha256::digest(MIME))).fetch_all(&fixture.db).await.unwrap();
    assert_eq!(imported, [1]);
    assert_eq!(
        fixture.request(ACTIONS, (None, None), Some(body)).await,
        moved
    );
    let path = format!("{ACTIONS}/{id}/undo");
    let rejected = fixture
        .request(
            &path,
            (
                Some(vec![]),
                Some(vec![
                    capabilities(),
                    status("Trash", 59),
                    select("Projects", 57),
                    raw(70, r"\Answered", MIME),
                ]),
            ),
            Some(undo()),
        )
        .await;
    assert_eq!(rejected["state"], "failed", "{rejected}");
    assert_eq!(fixture.location(10).await, (2, 3, 57, 70));
    let undone = fixture
        .request(
            &path,
            (
                Some(vec![
                    capabilities(),
                    status("INBOX", 42),
                    select("Trash", 48),
                    raw(50, LOCAL_FLAGS, MIME),
                    move_uid(50, "INBOX", 42, 90),
                    select("INBOX", 42),
                    raw(90, LOCAL_FLAGS, MIME),
                ]),
                Some(vec![
                    capabilities(),
                    status("Trash", 59),
                    select("Projects", 57),
                    raw(70, PORTABLE, MIME),
                    status("Trash", 59),
                    raw(70, PORTABLE, MIME),
                    move_uid(70, "Trash", 59, 71),
                    select("Trash", 59),
                    raw(71, PORTABLE, MIME),
                ]),
            ),
            Some(undo()),
        )
        .await;
    assert_eq!(undone["state"], "done", "{undone}");
    assert_eq!(fixture.location(10).await, (1, 1, 42, 90));
    assert_eq!(copies().await.unwrap(), [(1, 90, true), (4, 71, true)]);
    assert_eq!(fixture.phase(string(&undone["id"])).await, "copy-trashed");
    assert_eq!(
        fixture
            .app
            .get(&format!("{ACTIONS}/{id}"), Some(&fixture.user), 200)
            .await["undoneBy"],
        undone["id"]
    );
}

#[tokio::test]
async fn cross_account_transfer_refuses_unconfirmed_append_and_account_generation_changes() {
    let fixture = Fixture::start().await;
    for (uid, completion, expected) in [
        (
            11,
            "{tag} OK [APPENDUID 99 72] wrong validity\r\n",
            "appending",
        ),
        (
            12,
            "{tag} OK [APPENDUID 57 73] stored\r\n",
            "append-confirmed",
        ),
    ] {
        fixture.message(uid, uid).await;
        let mut source = source_ready(uid);
        let mut destination = copy_ready();
        destination.push(copy(Some(completion)));
        if uid == 12 {
            source.extend([status("Trash", 48), raw(uid, LOCAL_FLAGS, MIME)]);
            destination.push(raw(73, PORTABLE, &format!("{MIME}altered")));
        }
        let result = fixture
            .request(
                ACTIONS,
                (Some(source), Some(destination)),
                Some(request(uid)),
            )
            .await;
        assert_eq!(result["state"], "uncertain");
        assert_eq!(fixture.phase(string(&result["id"])).await, expected);
        assert_eq!(fixture.location(uid).await, (1, 1, 42, uid));
        fixture
            .app
            .write(
                Method::POST,
                ACTIONS,
                Some(&fixture.user),
                request(uid),
                409,
            )
            .await;
    }
    let uid = 16;
    fixture.message(uid, uid).await;
    let pause = Arc::new(ListPause::default());
    let mut source = source_ready(uid);
    source.extend([status("Trash", 48), raw(uid, LOCAL_FLAGS, MIME)]);
    let mut destination = copy_ready();
    let mut copy = copy(Some("{tag} OK [APPENDUID 57 81] stored\r\n"));
    copy.pause = Some(pause.clone());
    destination.extend([copy, raw(81, PORTABLE, MIME)]);
    let (result, ()) = tokio::join!(
        fixture.request(
            ACTIONS,
            (Some(source), Some(destination)),
            Some(request(uid))
        ),
        async {
            timeout(Duration::from_secs(5), pause.entered.notified())
                .await
                .unwrap();
            sqlx::query("UPDATE accounts SET generation=generation+1 WHERE id=2")
                .execute(&fixture.db)
                .await
                .unwrap();
            pause.release.notify_one();
        }
    );
    assert_eq!(result["state"], "uncertain");
    let id = string(&result["id"]);
    assert_eq!(fixture.phase(id).await, "append-confirmed");
    assert_eq!(fixture.location(uid).await, (1, 1, 42, uid));
    let review = fixture
        .request(
            &format!("{ACTIONS}/{id}/transfers/{uid}"),
            (
                Some(vec![examine("INBOX", 42), search("UID 16", &[16])]),
                None,
            ),
            None,
        )
        .await;
    assert_eq!(review["source"]["presence"], "present");
    assert_eq!(review["destination"]["presence"], "folder-changed");
}

#[tokio::test]
async fn cross_account_transfer_crash_retains_phase_and_read_only_review() {
    let mut fixture = Fixture::start().await;
    for (uid, after_move, phase) in [(14, false, "appending"), (15, true, "preserving-source")] {
        fixture.message(uid, uid).await;
        let pause = Arc::new(ListPause::default());
        let mut source = source_ready(uid);
        let mut destination = copy_ready();
        if after_move {
            let mut drop = disconnect(format!("UID MOVE {uid} \"Trash\""));
            drop.pause = Some(pause.clone());
            source.extend([status("Trash", 48), raw(uid, LOCAL_FLAGS, MIME), drop]);
            destination.extend([
                copy(Some("{tag} OK [APPENDUID 57 80] stored\r\n")),
                raw(80, PORTABLE, MIME),
            ]);
        } else {
            let mut copy = copy(None);
            copy.pause = Some(pause.clone());
            destination.push(copy);
        }
        let peers = fixture.peers((Some(source), Some(destination)));
        let body = request(uid);
        let interrupted = tokio::spawn(
            fixture
                .app
                .mutation(Method::POST, ACTIONS, Some(&fixture.user))
                .json(&body)
                .send(),
        );
        timeout(Duration::from_secs(6), pause.entered.notified())
            .await
            .unwrap();
        let id: String = sqlx::query_scalar("SELECT id FROM actions WHERE request_id=?")
            .bind(string(&body["requestId"]))
            .fetch_one(&fixture.db)
            .await
            .unwrap();
        assert_eq!(fixture.phase(&id).await, phase);
        fixture.app.stop().await;
        pause.release.notify_one();
        for peer in peers {
            finished(peer).await;
        }
        assert!(interrupted.await.unwrap().is_err());
        fixture.app.start("--http-only").await;
        sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
            .bind(&id)
            .execute(&fixture.db)
            .await
            .unwrap();
        let recovered = fixture.request(ACTIONS, (None, None), Some(body)).await;
        assert_eq!(recovered["state"], "uncertain");
        assert_eq!(fixture.phase(&id).await, phase);
        assert_eq!(fixture.location(uid).await, (1, 1, 42, uid));
        fixture
            .app
            .write(
                Method::POST,
                ACTIONS,
                Some(&fixture.user),
                request(uid),
                409,
            )
            .await;
        let review_path = format!("{ACTIONS}/{id}/transfers/{uid}");
        fixture
            .app
            .get(&review_path, Some(&fixture.other), 404)
            .await;
        let present = if after_move { vec![] } else { vec![uid] };
        let review = fixture
            .request(
                &review_path,
                (
                    Some(vec![
                        examine("INBOX", 42),
                        search(&format!("UID {uid}"), &present),
                    ]),
                    after_move.then(|| vec![examine("Projects", 57), search("UID 80", &[80])]),
                ),
                None,
            )
            .await;
        assert_eq!(review["phase"], phase);
        assert_eq!(
            review["source"]["presence"],
            if after_move { "missing" } else { "present" }
        );
        assert_eq!(
            review["destination"]["presence"],
            if after_move {
                "present"
            } else {
                "unconfirmed-uid"
            }
        );
        assert_eq!(review["sourceTrash"]["presence"], "unconfirmed-uid");
        if !after_move {
            sqlx::query("DELETE FROM placements WHERE id=?")
                .bind(uid)
                .execute(&fixture.db)
                .await
                .unwrap();
            fixture.message(100, uid).await;
            fixture
                .app
                .write(
                    Method::POST,
                    ACTIONS,
                    Some(&fixture.user),
                    request(100),
                    409,
                )
                .await;
        }
    }
}
