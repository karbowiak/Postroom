use reqwest::{Method, header};
use serde_json::{Value, json};

use uuid::Uuid;

use crate::{
    openapi::{elements, members},
    support::{App, User, response, string},
};

const DRAFTS: &str = "/api/drafts";
const COMPOSE: &str = "/api/configuration/mail/compose";
const QUEUE: &str = "/api/outbox";

async fn no_body(app: &App, method: Method, path: &str, user: &User, status: u16) -> Value {
    response(app.mutation(method, path, Some(user)), status)
        .await
        .json()
        .await
        .unwrap()
}

async fn cron(app: &App) {
    let result = app.run(&["cron:run", "--once"]).await;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[tokio::test]
async fn outbox_draft_lifecycle_and_durable_dispatch() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    assert_eq!(
        app.get(DRAFTS, Some(&owner), 200).await,
        json!({"drafts":[],"total":0,"nextOffset":null})
    );
    let db = app.db(Some(&owner)).await;
    let server = app.db(None).await;
    sqlx::raw_sql("INSERT INTO accounts(id,type,label,email,host,port,security,username,secret,smtp_host,smtp_port,smtp_security,smtp_username,smtp_secret,next_sync_at)
        VALUES(1,'mail','fixture','owner@example.test','127.0.0.1',993,'tls','fixture',X'00','127.0.0.1',465,'tls','fixture',X'00',unixepoch()+86400);
        INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity)
        VALUES(1,1,'Sent','Sent',1,'sent',7);").execute(&db).await.unwrap();
    let id = Uuid::new_v4().to_string();
    let path = format!("{DRAFTS}/{id}");
    app.get(DRAFTS, None, 401).await;
    response(
        app.request(Method::POST, DRAFTS)
            .header(header::COOKIE, &owner.cookie)
            .json(&json!({})),
        403,
    )
    .await;
    let defaults = json!({"signature":"","sendDelay":5,"defaultAccount":null});
    assert_eq!(app.get(COMPOSE, Some(&owner), 200).await, defaults);
    assert_eq!(
        app.write(
            Method::PATCH,
            COMPOSE,
            Some(&owner),
            json!({"signature":"Fixture signature","sendDelay":30}),
            200
        )
        .await,
        json!({"signature":"Fixture signature","sendDelay":30,"defaultAccount":null})
    );
    assert_eq!(app.get(COMPOSE, Some(&other), 200).await, defaults);
    let created = app
        .write(Method::POST, DRAFTS, Some(&owner), json!({"id":id}), 200)
        .await;
    assert_eq!(created["id"], id);
    assert_eq!(created["revision"], 1);
    assert_eq!(created["text"], "\n\n-- \nFixture signature");
    assert_eq!(
        created["messageId"],
        format!("<postroom.{id}@example.test>")
    );
    assert_eq!(
        app.write(Method::POST, DRAFTS, Some(&owner), json!({"id":id}), 200)
            .await,
        created
    );
    app.get(&path, Some(&other), 404).await;
    assert_eq!(
        app.get(DRAFTS, Some(&other), 200).await,
        json!({"drafts":[],"total":0,"nextOffset":null})
    );

    let attachment = app
        .write(
            Method::POST,
            &format!("{path}/attachments"),
            Some(&owner),
            json!({
                "filename":"../fixture.txt","contentType":"text/plain","base64":"Zml4dHVyZQ=="
            }),
            200,
        )
        .await;
    assert_eq!(attachment["filename"], "fixture.txt");
    assert_eq!(attachment["size"], 7);
    let update = json!({"revision":1,"subject":"Disposable test message","text":"Fixture contents",
        "to":["recipient@example.test"],"bcc":["private@example.test"],"attachmentIds":[attachment["id"]]});
    let saved = app
        .write(Method::PUT, &path, Some(&owner), update.clone(), 200)
        .await;
    assert_eq!(saved["revision"], 2);
    assert_eq!(saved["attachments"], json!([attachment]));
    assert_eq!(
        app.get(DRAFTS, Some(&owner), 200).await["drafts"][0]["subject"],
        update["subject"]
    );
    app.write(Method::PUT, &path, Some(&owner), update, 409)
        .await;
    let send = format!("{path}/send");
    let queued = app
        .write(
            Method::POST,
            &send,
            Some(&owner),
            json!({"revision":2}),
            200,
        )
        .await;
    assert_eq!(queued["state"], "queued");
    assert_eq!(
        app.get(QUEUE, Some(&owner), 200).await["drafts"][0]["id"],
        id
    );
    assert_eq!(app.get(DRAFTS, Some(&owner), 200).await["total"], 0);
    assert!(queued["sendAt"].is_i64());
    assert_eq!(queued["messageId"], created["messageId"]);
    no_body(&app, Method::DELETE, &path, &owner, 409).await;
    let cancelled = no_body(
        &app,
        Method::POST,
        &format!("{path}/cancel?revision=2"),
        &owner,
        200,
    )
    .await;
    assert_eq!(cancelled["state"], "draft");
    assert_eq!(cancelled["revision"], 3);
    assert!(cancelled["sendAt"].is_null());
    app.write(
        Method::POST,
        &send,
        Some(&owner),
        json!({"revision":2}),
        409,
    )
    .await;
    assert_eq!(app.get(QUEUE, Some(&owner), 200).await["total"], 0);
    assert_eq!(
        no_body(
            &app,
            Method::DELETE,
            &format!("{path}?revision=3"),
            &owner,
            200
        )
        .await,
        json!({"discarded":true})
    );
    app.get(&path, Some(&owner), 404).await;

    sqlx::raw_sql("INSERT INTO messages(id,identity,subject,from_address,message_id,text,has_attachments,size,body_cached)
        VALUES(45,'fixture','Original','owner@example.test','original@example.test','Original text',1,500,1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen) VALUES(1,45,1,7,9,1);
        INSERT INTO attachments(message_id,part,filename,content_type,inline,data) VALUES(45,0,'test.txt','text/plain',0,x'01');
        INSERT INTO message_addresses(message_id,role,position,address) VALUES
          (45,'to',0,'visible@example.test'),(45,'cc',0,'copy@example.test'),(45,'bcc',0,'hidden@example.test'),(45,'reply_to',0,'reply@example.test');
        INSERT INTO accounts(id,type,label,email,host,port,security,username,secret,next_sync_at)
        VALUES(2,'mail','second','second@example.test','127.0.0.1',993,'tls','second',X'00',unixepoch()+86400);").execute(&db).await.unwrap();
    let raw=b"From: owner@example.test\r\nReply-To: reply@example.test\r\nTo: visible@example.test\r\nCc: copy@example.test\r\nBcc: hidden@example.test\r\nMessage-ID: <original@example.test>\r\nReferences: <older@example.test>\r\nSubject: Original\r\n\r\nOriginal text\r\n";
    sqlx::query("INSERT INTO message_sources(message_id,raw) VALUES(45,?)")
        .bind(&raw[..])
        .execute(&db)
        .await
        .unwrap();
    app.write(
        Method::PATCH,
        COMPOSE,
        Some(&other),
        json!({"defaultAccount":2}),
        404,
    )
    .await;
    app.write(
        Method::POST,
        DRAFTS,
        Some(&other),
        json!({"mailAccountId":2}),
        404,
    )
    .await;
    for settings in [json!({"defaultAccount":2}), json!({"sendDelay":30})] {
        assert_eq!(
            app.write(Method::PATCH, COMPOSE, Some(&owner), settings, 200)
                .await["defaultAccount"],
            2
        );
    }
    for (body, account) in [(json!({}), 2), (json!({"mailAccountId":1}), 1)] {
        assert_eq!(
            app.write(Method::POST, DRAFTS, Some(&owner), body, 200)
                .await["mailAccountId"],
            account
        );
    }
    let reply = app
        .write(
            Method::POST,
            DRAFTS,
            Some(&owner),
            json!({"mode":"reply-all","placementId":1}),
            200,
        )
        .await;
    for (key, value) in members(
        &json!({"mailAccountId":1,"to":["reply@example.test","visible@example.test"],
        "cc":["copy@example.test"],"bcc":[],"inReplyTo":"<original@example.test>",
        "references":["<older@example.test>","<original@example.test>"]}),
    ) {
        assert_eq!(&reply[key], value);
    }
    let other_reply = app
        .write(
            Method::POST,
            DRAFTS,
            Some(&owner),
            json!({"mode":"reply","placementId":1,"mailAccountId":2}),
            200,
        )
        .await;
    assert_eq!(other_reply["mailAccountId"], 2);
    let target: Option<(i64, Option<i64>)> =
        sqlx::query_as("SELECT reply_account_id,reply_due_at FROM drafts WHERE id=? AND source_message_id=45 AND reply_placement_id=1")
            .bind(string(&other_reply["id"]))
            .fetch_optional(&db)
            .await
            .unwrap();
    assert_eq!(target, Some((1, None)));
    let forward = app
        .write(
            Method::POST,
            DRAFTS,
            Some(&owner),
            json!({"mode":"forward","placementId":1}),
            200,
        )
        .await;
    let target: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM drafts WHERE id=? AND reply_placement_id IS NOT NULL")
            .bind(string(&forward["id"]))
            .fetch_optional(&db)
            .await
            .unwrap();
    assert_eq!(target, None);
    assert_eq!(forward["attachments"][0]["filename"], "test.txt");
    // A copy from an older UID validity, or in a folder that cannot be selected, is gone.
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,selectable,uid_validity) VALUES(3,1,'Hidden','Hidden',0,5);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(2,45,1,6,9),(3,45,3,5,9);")
        .execute(&db).await.unwrap();
    for (mode, placement) in [("reply", 2), ("forward", 3)] {
        app.write(
            Method::POST,
            DRAFTS,
            Some(&owner),
            json!({"mode":mode,"placementId":placement}),
            404,
        )
        .await;
    }
    assert!(
        app.write(
            Method::PATCH,
            COMPOSE,
            Some(&owner),
            json!({"defaultAccount":null}),
            200
        )
        .await["defaultAccount"]
            .is_null()
    );
    assert_eq!(
        app.write(Method::POST, DRAFTS, Some(&owner), json!({}), 200)
            .await["mailAccountId"],
        1
    );
    let reply_id = string(&reply["id"]);
    let reply_path = format!("{DRAFTS}/{reply_id}");
    app.write(
        Method::POST,
        &format!("{reply_path}/send"),
        Some(&owner),
        json!({"revision":1}),
        200,
    )
    .await;
    let delete =
        "DELETE FROM river_job WHERE kind='mail_outbox' AND json_extract(args,'$.draft_id')=?";
    sqlx::query(delete)
        .bind(reply_id)
        .execute(&server)
        .await
        .unwrap();
    sqlx::query("UPDATE drafts SET send_at=1 WHERE id=?")
        .bind(reply_id)
        .execute(&db)
        .await
        .unwrap();
    cron(&app).await;
    let jobs: Vec<(String, i64)> = sqlx::query_as(
        "SELECT json(args),user_id FROM river_job JOIN job_runs ON job_id=id
        WHERE kind='mail_outbox' AND json_extract(args,'$.draft_id')=?",
    )
    .bind(reply_id)
    .fetch_all(&server)
    .await
    .unwrap();
    let [(args, actor)] = jobs.as_slice() else {
        panic!("{jobs:?}")
    };
    let args: Value = serde_json::from_str(args).unwrap();
    let tenant: i64 = owner.id.parse().unwrap();
    assert!(args["dispatch_id"].is_string());
    assert_eq!(
        args,
        json!({"draft_id":reply_id,"dispatch_id":args["dispatch_id"],"user_id":tenant})
    );
    assert_eq!(*actor, tenant);
    sqlx::query(delete)
        .bind(reply_id)
        .execute(&server)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE drafts SET state='sending',lease_id='interrupted',lease_until=1 WHERE id=?",
    )
    .bind(reply_id)
    .execute(&db)
    .await
    .unwrap();
    cron(&app).await;
    assert_eq!(
        app.get(&reply_path, Some(&owner), 200).await["state"],
        "uncertain"
    );
    let count:i64=sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='mail_outbox' AND json_extract(args,'$.draft_id')=?")
        .bind(reply_id).fetch_one(&server).await.unwrap();
    assert_eq!(count, 0);
    let due: Option<i64> = sqlx::query_scalar("SELECT reply_due_at FROM drafts WHERE id=?")
        .bind(reply_id)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(due, None);
}

#[tokio::test]
async fn drafts_and_outbox_pagination_and_provider_mirror_identity() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    app.get("/api/drafts", Some(&alice), 200).await;
    let db = app.db(Some(&alice)).await;
    sqlx::raw_sql("INSERT INTO accounts(id,type,label,email,next_sync_at) VALUES(1,'mail','one','one@example.test',unixepoch()+86400);
        INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES(2,1,'Drafts','Drafts','drafts',88);
        INSERT INTO messages(id,identity,size) VALUES(51,'provider copy',1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,draft) VALUES(60,51,2,88,7,1);").execute(&db).await.unwrap();
    let states = [
        "draft",
        "draft",
        "queued",
        "sending",
        "uncertain",
        "sent-unfiled",
        "sent",
        "discarded",
    ];
    for (n, state) in states.iter().enumerate() {
        let id = Uuid::from_u128(n as u128 + 1).to_string();
        let fields = json!({"to":["recipient@example.test"],"subject":format!("Fixture {n}"),"text":"private body"});
        sqlx::query("INSERT INTO drafts(id,account_id,fields,message_id,state,created_at,updated_at) VALUES(?1,1,?2,?1,?3,1,?4)")
          .bind(id).bind(fields.to_string()).bind(state).bind(n as i64).execute(&db).await.unwrap();
    }
    sqlx::query("UPDATE drafts SET mirror_folder_id=2,mirror_uid_validity=88,mirror_uid=7,mirror_generation=1,mirror_revision=1,mirror_token='token',mirror_phase='confirmed' WHERE updated_at=1").execute(&db).await.unwrap();
    for (path, total) in [(DRAFTS, 2), (QUEUE, 4)] {
        app.get(path, None, 401).await;
        assert_eq!(app.get(path, Some(&bob), 200).await["total"], 0);
        let all = app.get(path, Some(&alice), 200).await;
        assert_eq!(all["total"], total);
        assert!(all["nextOffset"].is_null());
        for (index, row) in elements(&all["drafts"]).iter().enumerate() {
            let page = app
                .get(&format!("{path}?limit=1&offset={index}"), Some(&alice), 200)
                .await;
            assert_eq!(page["drafts"][0], *row);
            assert_eq!(page["total"], total);
            assert_eq!(
                page["nextOffset"],
                json!((index + 1 < total).then_some(index + 1))
            );
            assert_eq!(row["recipients"], json!(["recipient@example.test"]));
            assert!(row.get("text").is_none());
        }
        for query in [
            "limit=0",
            "limit=101",
            "offset=-1",
            "mailAccountId=0",
            "limit=many",
        ] {
            let problem = app.get(&format!("{path}?{query}"), Some(&alice), 400).await;
            assert!(problem["message"].is_string(), "{query}: {problem}");
        }
        assert_eq!(
            app.get(&format!("{path}?query=RECIPIENT"), Some(&alice), 200)
                .await["total"],
            total
        );
        assert_eq!(
            app.get(&format!("{path}?mailAccountId=2"), Some(&alice), 200)
                .await["total"],
            0
        );
    }
    let path = format!("{DRAFTS}/{}", Uuid::from_u128(2));
    // A malformed draft path or revision answers with a problem, as an invalid draft ID does.
    for (method, target) in [
        (Method::GET, format!("{DRAFTS}/%FF")),
        (Method::DELETE, format!("{path}?revision=latest")),
        (Method::POST, format!("{path}/cancel?revision=latest")),
        (Method::POST, format!("{path}/mirror?revision=latest")),
    ] {
        let problem = no_body(&app, method, &target, &alice, 400).await;
        assert!(problem["message"].is_string(), "{target}: {problem}");
    }
    assert_eq!(
        app.get(&path, Some(&alice), 200).await["mirrorStatus"],
        "mirrored"
    );
    sqlx::query("UPDATE folders SET uid_validity=90")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        app.get(&path, Some(&alice), 200).await["mirrorStatus"],
        "pending"
    );
    let spec = app.get("/openapi.json", None, 200).await;
    assert_eq!(
        spec["paths"][QUEUE]["get"]["security"],
        json!([{"session":[]}])
    );
    assert!(spec["paths"]["/api/mail/drafts"].is_null());
}
