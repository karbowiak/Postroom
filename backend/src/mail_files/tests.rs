use super::*;

use crate::{
    mail_api::{seed_session, spec},
    storage::Store,
};
use anyhow::Result;
use axum::http::header;
use serde_json::{Value, json};

const ALICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOB: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[test]
fn files_openapi_describes_typed_filters_and_response() -> anyhow::Result<()> {
    aide::generate::infer_responses(true);
    aide::generate::extract_schemas(true);
    let spec = spec(routes());
    let route = &spec["paths"]["/api/files"]["get"];

    assert!(route["security"][0]["session"].is_array());
    assert_eq!(
        route["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/MailFilePage"
    );
    let parameters = route["parameters"].as_array().unwrap();
    assert_eq!(parameters.len(), 12);
    assert!(parameters.iter().all(|param| param["in"] == "query"));
    let parameter = |name| {
        parameters
            .iter()
            .find(|param| param["name"] == name)
            .unwrap()
    };
    assert_eq!(parameter("after")["schema"]["format"], "date");
    assert_eq!(parameter("limit")["schema"]["maximum"], 200);
    assert_eq!(parameter("offset")["schema"]["maximum"], 1_000_000);
    assert!(spec["components"]["schemas"]["MailFileKind"]["enum"].is_array());
    Ok(())
}

async fn seed_tenant(store: &Store, user: i64, token: &str) -> Result<()> {
    seed_session(store, user, token, &format!("files-{user}")).await?;
    let mailbox = store.mailbox(user).await?;
    sqlx::raw_sql(
        r#"
        INSERT INTO accounts(id,type,label) VALUES (1,'mail','Fixture');
        INSERT INTO folders(id,account_id,path,name,delimiter,selectable,role,uid_validity)
        VALUES (10,1,'INBOX','Inbox','/',1,'inbox',42);
    "#,
    )
    .execute(&mailbox.db)
    .await?;
    Ok(())
}

async fn seed_files(db: &SqlitePool) -> Result<()> {
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,label) VALUES (2,'mail','Fixture');
        INSERT INTO folders(id,account_id,path,name,delimiter,selectable,role,special_use,uid_validity)
        VALUES (11,1,'Mail Sent','Mail Sent','/',1,'sent',NULL,42),
               (12,1,'Archive','Archive','/',1,'archive','archive',42),
               (13,1,'Projects','Projects','/',1,NULL,NULL,42),
               (14,1,'Deleted','Deleted','/',1,'trash',NULL,42),
               (15,1,'Quarantine','Quarantine','.',1,'junk',NULL,42),
               (16,1,'Quarantine.Sub','Quarantine.Sub','.',1,NULL,NULL,42),
               (17,1,'Draft','Draft','/',1,'drafts',NULL,42),
               (18,1,'Outbox','Outbox','/',1,'outbox',NULL,42),
               (19,1,'Unselectable','Unselectable','/',0,NULL,NULL,42),
               (20,2,'INBOX','Inbox','/',1,'inbox',NULL,42),
               (21,2,'Quarantine.Sub','Quarantine.Sub','.',1,NULL,NULL,42);

        CREATE TEMP TABLE fixtures(id,folder,day,subject,sender,recipients,body,flags,has_attachments);
        INSERT INTO fixtures VALUES
            (101,10,'2026-10-01T23:59:59Z','Quarterly','Ada <ada@example.test>','["anthropic@example.test"]','Model calibration','[]',1),
            (102,10,'2026-10-02T00:00:00Z','Anthropic update','Grace <grace@example.test>','[]','Model calibration','[]',0),
            (103,11,'2026-10-03','Presentation','Ada <ada@example.test>','["grace@example.test", "two@example.test"]','','[]',1),
            (104,12,'2026-10-04','Archives','Grace <grace@example.test>','[]','','[]',1),
            (105,13,NULL,'Unknown Date','sender@example.test','[]','','[]',1),
            (106,14,'2026-10-06','Deleted','sender@example.test','[]','Model calibration','[]',1),
            (107,15,'2026-10-07','Spam Root','sender@example.test','[]','','[]',1),
            (108,16,'2026-10-08','Spam Child','sender@example.test','[]','','[]',1),
            (109,10,'2026-10-09','Flagged Junk','sender@example.test','[]','','["$JuNk"]',1),
            (110,17,'2026-10-10','Draft','sender@example.test','[]','','[]',1),
            (111,18,'2026-10-11','Outbox','sender@example.test','[]','','[]',1),
            (112,20,'2026-10-12','Other Account','sender@example.test','[]','','[]',1),
            (113,21,'2026-10-13','Similar Path','sender@example.test','[]','','[]',1),
            (114,10,'2026-10-14','No Cached Part','sender@example.test','[]','','[]',1),
            (115,19,'2026-10-15','No Selection','sender@example.test','[]','','[]',1);
        INSERT INTO messages(id,identity,sent_at,subject,from_address,text,has_attachments,size,body_cached)
        SELECT id,'file:'||id,unixepoch(day),subject,sender,body,has_attachments,25,1 FROM fixtures;
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at,junk)
        SELECT id,id,folder,42,id,unixepoch(day),flags<>'[]' FROM fixtures;
        INSERT INTO message_addresses(message_id,role,position,address)
        SELECT v.id,'to',r.key,r.value FROM fixtures v,json_each(v.recipients) r;
        INSERT INTO message_search(rowid,subject,sender,recipients,text)
        SELECT id,subject,sender,recipients,body FROM fixtures;
        DROP TABLE fixtures;

        WITH parts(id,part,filename,mime,inline,size) AS (VALUES
            (101,0,'Quarterly_Report.pdf','application/octet-stream',0,9),
            (101,1,'logo.png','image/png',1,12),
            (101,2,'Quarterly_Report.pdf','application/pdf',0,9),
            (102,0,'quarterly_report.PDF','application/octet-stream',0,9),
            (103,0,'slides.DOCX','application/octet-stream',0,8),
            (104,0,'archive.zip','application/zip',0,12),
            (105,0,'note.ics','text/calendar',0,0),
            (106,0,'deleted.pdf','application/pdf',0,4),
            (107,0,'junk.pdf','application/pdf',0,4),
            (108,0,'nested.pdf','application/pdf',0,4),
            (109,0,'flagged.pdf','application/pdf',0,4),
            (110,0,'draft.pdf','application/pdf',0,4),
            (111,0,'outbox.pdf','application/pdf',0,4),
            (112,0,'table','text/csv',0,4),
            (113,0,NULL,'',0,5),
            (115,0,'non-selectable.pdf','application/pdf',0,1))
        INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
        SELECT id,part,filename,mime,inline,zeroblob(size) FROM parts;
    "#).execute(db).await?;
    Ok(())
}

fn names(page: &Value) -> Vec<&str> {
    page["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["filename"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn files_route_filters_tenant_cached_parts_and_reuses_downloads() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().into()).await?;
    seed_tenant(&store, 1, ALICE).await?;
    seed_tenant(&store, 2, BOB).await?;
    let first = store.mailbox(1).await?;
    seed_files(&first.db).await?;
    let second = store.mailbox(2).await?;
    sqlx::raw_sql(r#"
        INSERT INTO messages(id,identity,subject,text,size) VALUES(101,'bob','Anthropic','Model calibration',1);
        INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES(101,10,42,101);
        INSERT INTO message_search(rowid,subject,text) SELECT id,subject,text FROM messages;
        INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
        VALUES (101,0,'bob.pdf','application/pdf',0,x'01');
    "#).execute(&second.db).await?;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let queue = riverqueue::Client::builder(store.server.clone()).build()?;
    let app = crate::api::router(Server { store, queue });
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let client = reqwest::Client::builder().no_proxy().build()?;
    let get = |path: &str, session: &str| {
        client
            .get(format!("http://{address}{path}"))
            .header(header::COOKIE, format!("imapmcp_session={session}"))
    };
    let list = async |query: &[(&str, &str)]| -> Result<Value> {
        Ok(get("/api/files", ALICE)
            .query(query)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    };

    let status = client
        .get(format!("http://{address}/api/files"))
        .send()
        .await?
        .status();
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let default = list(&[]).await?;
    assert_eq!(default["total"], 8);
    assert_eq!(
        (default["limit"].as_u64(), default["offset"].as_u64()),
        (Some(50), Some(0))
    );
    assert_eq!(
        names(&default),
        [
            "attachment",
            "table",
            "archive.zip",
            "slides.DOCX",
            "quarterly_report.PDF",
            "Quarterly_Report.pdf",
            "Quarterly_Report.pdf",
            "note.ics"
        ]
    );
    assert_eq!(
        default["files"][0]["contentType"],
        "application/octet-stream"
    );
    assert!(default["files"][7]["date"].is_null());

    let keywords = list(&[("query", "ánthrop, mod")]).await?;
    assert_eq!(keywords["total"], 3);
    assert_eq!(
        names(&keywords),
        [
            "quarterly_report.PDF",
            "Quarterly_Report.pdf",
            "Quarterly_Report.pdf"
        ]
    );
    let richest = &keywords["files"][2];
    assert_eq!(
        richest,
        &json!({"messageId":101,"part":2,"placementId":101,"filename":"Quarterly_Report.pdf",
        "contentType":"application/pdf","size":9,"kind":"pdf","date":"2026-10-01T23:59:59.000Z",
        "subject":"Quarterly","sender":"Ada <ada@example.test>","recipients":"anthropic@example.test",
        "folder":"INBOX","accountId":1,"sent":false})
    );
    assert_eq!(list(&[("query", "_")]).await?["total"], 3);
    assert_eq!(list(&[("query", "%")]).await?["total"], 0);
    assert_eq!(
        names(&list(&[("person", "GRACE"), ("sort", "name")]).await?),
        ["archive.zip", "quarterly_report.PDF", "slides.DOCX"]
    );
    assert_eq!(
        names(&list(&[("direction", "sent"), ("kind", "document")]).await?),
        ["slides.DOCX"]
    );
    assert_eq!(
        list(&[("folder", "sent"), ("direction", "received")]).await?["total"],
        0
    );
    assert_eq!(
        names(&list(&[("folder", "archive"), ("kind", "archive")]).await?),
        ["archive.zip"]
    );
    assert_eq!(
        names(&list(&[("folder", "other")]).await?),
        ["attachment", "note.ics"]
    );
    assert_eq!(
        names(&list(&[("folder", "trash"), ("query", "model")]).await?),
        ["deleted.pdf"]
    );
    assert_eq!(
        names(
            &list(&[
                ("accountId", "2"),
                ("kind", "spreadsheet"),
                ("folder", "inbox")
            ])
            .await?
        ),
        ["table"]
    );
    assert_eq!(list(&[("accountId", "9999")]).await?["total"], 0);
    assert_eq!(
        list(&[("after", "2026-10-01"), ("before", "2026-10-01")]).await?["total"],
        2
    );
    assert_eq!(
        names(&list(&[("after", "2026-10-02"), ("before", "2026-10-02")]).await?),
        ["quarterly_report.PDF"]
    );

    let sorted = list(&[("sort", "size"), ("limit", "2"), ("offset", "1")]).await?;
    assert_eq!(sorted["total"], 8);
    assert_eq!(
        names(&sorted),
        ["quarterly_report.PDF", "Quarterly_Report.pdf"]
    );
    assert_eq!(
        list(&[("limit", "2"), ("offset", "8")]).await?,
        json!({"files":[],"total":8,"limit":2,"offset":8})
    );
    assert_eq!(
        names(&list(&[("sort", "name"), ("order", "desc"), ("limit", "1")]).await?),
        ["table"]
    );

    for (field, invalid) in [
        ("limit", "0"),
        ("limit", "201"),
        ("offset", "1000001"),
        ("after", "2026-02-29"),
        ("before", "2026-10-02T00:00:00Z"),
        ("kind", "binary"),
        ("folder", "junk"),
        ("accountId", "0"),
    ] {
        let response = get("/api/files", ALICE)
            .query(&[(field, invalid)])
            .send()
            .await?;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "accepted {field}={invalid}"
        );
        assert!(response.json::<Value>().await?["message"].is_string());
    }
    let bob: Value = get("/api/files", BOB)
        .query(&[("query", "anthrop mod")])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(names(&bob), ["bob.pdf"]);
    let bob_scope: Value = get("/api/files?accountId=2", BOB)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(bob_scope["total"], 0);
    let download = get("/api/messages/101/attachments/2", ALICE)
        .send()
        .await?
        .error_for_status()?;
    assert_eq!(download.bytes().await?.as_ref(), &[0; 9]);
    assert_eq!(
        get("/api/messages/101/attachments/2", BOB)
            .send()
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );
    server.abort();
    Ok(())
}
