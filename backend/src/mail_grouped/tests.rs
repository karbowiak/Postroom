use super::*;

use anyhow::Result;
use axum::http::header;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{
    db::work::{self, Kind},
    mail_api::{seed_session, spec},
    storage::Store,
};

const ALICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOB: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[test]
fn grouped_routes_publish_typed_queries_and_card_variants() -> anyhow::Result<()> {
    aide::generate::infer_responses(true);
    aide::generate::extract_schemas(true);
    let spec = spec(routes());
    assert!(
        spec["components"]["schemas"]["MailCardLead"]["properties"]["highlights"]
            .to_string()
            .contains("#/components/schemas/MailHighlight")
    );
    assert!(spec["components"]["schemas"]["MailHighlight"]["oneOf"].is_array());
    for (path, response, filters) in [
        ("/api/inbox", "GroupedMailPage", 9),
        ("/api/inbox/members", "BundleMembersPage", 10),
        ("/api/inbox/counts", "BundleCounts", 3),
    ] {
        let endpoint = &spec["paths"][path]["get"];

        assert!(endpoint["security"][0]["session"].is_array());
        assert_eq!(endpoint["parameters"].as_array().unwrap().len(), filters);
        assert_eq!(
            endpoint["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            format!("#/components/schemas/{response}")
        );
    }
    assert_eq!(
        spec["components"]["schemas"]["GroupedCard"]["oneOf"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    Ok(())
}

struct Fixture {
    _root: tempfile::TempDir,
    store: Store,
    base: String,
    client: reqwest::Client,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn new() -> Result<Self> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().into()).await?;
        for (user, token) in [(1_i64, ALICE), (2, BOB)] {
            seed_session(&store, user, token, &format!("grouped-{user}")).await?;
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
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", listener.local_addr()?);
        let queue = riverqueue::Client::builder(store.server.clone()).build()?;
        let app = crate::api::router(Server {
            store: store.clone(),
            queue,
        });
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let client = reqwest::Client::builder().no_proxy().build()?;
        Ok(Self {
            _root: root,
            store,
            base,
            client,
            server,
        })
    }

    fn get(&self, path: &str, session: &str, query: &[(&str, &str)]) -> reqwest::RequestBuilder {
        self.client
            .get(format!("{}{path}", self.base))
            .header(header::COOKIE, format!("imapmcp_session={session}"))
            .query(query)
    }

    async fn list(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let response = self.get(path, ALICE, query).send().await?;
        let status = response.status();
        let body = response.json::<Value>().await?;
        assert_eq!(status, StatusCode::OK, "{path} {query:?} returned {body}");
        Ok(body)
    }
}

fn representatives(page: &Value) -> Vec<i64> {
    page["days"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|day| day["rows"].as_array().unwrap())
        .map(|row| {
            row["message"]["id"]
                .as_i64()
                .or_else(|| row["newest"]["id"].as_i64())
                .unwrap()
        })
        .collect()
}

fn message_ids(page: &Value) -> Vec<i64> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].as_i64().unwrap())
        .collect()
}

async fn put_message(db: &SqlitePool, id: i64, folder: i64, timestamp: &str) -> Result<()> {
    sqlx::query("INSERT INTO messages(id,identity,sent_at,subject,from_address,snippet,text,size,body_cached)
        VALUES(?1,'fixture:'||?1,unixepoch(?2),'Fixture subject','Synthetic sender','Fixture snippet','Cached fixture',12,1)")
        .bind(id).bind(timestamp).execute(db).await?;
    sqlx::query(
        "INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at)
        SELECT ?1,?1,f.id,f.uid_validity,?1,unixepoch(?2) FROM folders f WHERE f.id=?3",
    )
    .bind(id)
    .bind(timestamp)
    .bind(folder)
    .execute(db)
    .await?;
    Ok(())
}

#[tokio::test]
async fn grouped_http_scopes_bundles_day_counts_and_tenants() -> Result<()> {
    let fixture = Fixture::new().await?;
    let alice = fixture.store.mailbox(1).await?;
    let db = &alice.db;
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,label) VALUES (2,'mail','Fixture');
        INSERT INTO folders(id,account_id,path,name,delimiter,selectable,role,special_use,uid_validity)
        VALUES (11,1,'Archive','Archive','/',1,'archive','archive',42),
               (12,1,'Draft','Draft','/',1,'drafts',NULL,42),
               (20,2,'INBOX','Inbox','/',1,'inbox',NULL,42);
        INSERT INTO tags(id,name,color,description,bundle,position)
        VALUES (1,'Later','red','',1,3),(2,'Winner','blue','',1,2),
               (3,'Unbundled','teal','',0,1),(4,'Suggested','amber','',1,0);
    "#).execute(db).await?;
    for (id, folder, stamp) in [
        (91, 10, "2026-03-28T22:59:59Z"),
        (92, 10, "2026-03-28T23:00:00Z"),
        (93, 10, "2026-03-29T21:59:59Z"),
        (94, 10, "2026-03-29T22:00:00Z"),
        (95, 10, "2026-03-30T06:00:00Z"),
        (96, 20, "2026-03-30T09:00:00Z"),
        (97, 11, "2026-03-30T10:00:00Z"),
        (98, 12, "2026-03-30T11:00:00Z"),
        (99, 12, "2026-03-30T12:00:00Z"),
    ] {
        put_message(db, id, folder, stamp).await?;
    }
    sqlx::raw_sql(
        r#"
        UPDATE placements SET seen=1 WHERE id=94;
        UPDATE placements SET flagged=1 WHERE id=96;
        UPDATE messages SET has_attachments=1 WHERE id=96;
        UPDATE messages SET message_id='local@example.test' WHERE id=98;
        INSERT INTO drafts(id,account_id,fields,message_id,state,created_at,updated_at)
        VALUES('fixture-draft',1,'{}','<local@example.test>','draft',0,0);
        INSERT INTO message_tags(message_id,tag_id,source,state)
        VALUES(94,1,'manual','accepted'),(94,2,'manual','accepted'),
              (96,1,'manual','accepted'),(96,2,'manual','accepted'),(96,3,'manual','accepted'),
              (96,4,'ai','suggested'),(92,1,'manual','accepted'),(93,1,'manual','accepted'),
              (97,3,'manual','accepted'),(98,3,'manual','accepted'),(99,3,'manual','accepted');
    "#,
    )
    .execute(db)
    .await?;
    let queue = fixture
        .list("/api/mail-queue", &[("queue", "drafts")])
        .await?;
    assert_eq!(queue["total"], 2);
    assert_eq!(queue["messages"][0]["messageId"], 99);
    assert_eq!(queue["messages"][1]["draftId"], "fixture-draft");
    let bob = fixture.store.mailbox(2).await?;
    put_message(&bob.db, 95, 10, "2026-03-30T06:00:00Z").await?;

    let not_signed_in = fixture
        .client
        .get(format!("{}/api/inbox", fixture.base))
        .send()
        .await?;
    assert_eq!(not_signed_in.status(), StatusCode::UNAUTHORIZED);
    let page = fixture.list("/api/inbox", &[("folder", "INBOX")]).await?;
    assert_eq!(page["timeZone"], "Europe/Copenhagen");
    assert_eq!(representatives(&page), [96, 95, 93, 91]);
    assert_eq!(page["days"][0]["day"], "2026-03-30");
    assert_eq!(page["days"][1]["day"], "2026-03-29");
    assert_eq!(page["days"][2]["day"], "2026-03-28");
    assert!(page["nextCursor"].is_null());
    let day = &page["days"][0];
    assert_eq!(day["total"], 3);
    assert_eq!(day["unread"], 2);
    assert_eq!(
        day["rows"][0],
        json!({"kind":"bundle","tag":{"id":2,"name":"Winner","color":"blue"},
        "newest":{"id":96,"placementId":96,"revision":1,"accountId":2,"date":"2026-03-30T09:00:00.000Z","sender":"Synthetic sender","senderName":"","subject":"Fixture subject"},
        "total":2,"unread":1,"starred":true})
    );
    assert_eq!(page["days"][1]["rows"][0]["tag"]["id"], 1);
    let utc = fixture
        .list("/api/inbox", &[("folder", "INBOX"), ("timeZone", "UTC")])
        .await?;
    assert_eq!(utc["days"][0]["total"], 2);
    assert_eq!(utc["days"][0]["rows"][0]["kind"], "message");
    assert_eq!(utc["days"][0]["rows"][0]["message"]["tagCount"], 4);
    assert_eq!(
        utc["days"][0]["rows"][0]["message"]["tags"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(utc["days"][1]["total"], 2);

    let members = fixture
        .list(
            "/api/inbox/members",
            &[
                ("day", "2026-03-30"),
                ("bundleTagId", "2"),
                ("folder", "INBOX"),
            ],
        )
        .await?;
    assert_eq!(message_ids(&members), [96, 94]);
    assert!(members["nextCursor"].is_null());
    assert_eq!(members["messages"][0]["hasAttachments"], true);
    let losing = fixture
        .list(
            "/api/inbox/members",
            &[("day", "2026-03-30"), ("bundleTagId", "1")],
        )
        .await?;
    assert!(message_ids(&losing).is_empty());
    let tagged = fixture
        .list("/api/inbox", &[("tagId", "1"), ("folder", "INBOX")])
        .await?;
    assert_eq!(representatives(&tagged), [96, 94, 93, 92]);
    let filtered = fixture
        .list(
            "/api/inbox",
            &[
                ("flagged", "true"),
                ("hasAttachments", "true"),
                ("unread", "true"),
                ("accountId", "2"),
            ],
        )
        .await?;
    assert_eq!(representatives(&filtered), [96]);
    assert_eq!(filtered["days"][0]["rows"][0]["kind"], "message");
    assert_eq!(
        representatives(
            &fixture
                .list("/api/inbox", &[("collection", "archive")])
                .await?
        ),
        [97]
    );
    assert!(
        representatives(&fixture.list("/api/inbox", &[("accountId", "404")]).await?).is_empty()
    );

    let counts = fixture
        .list("/api/inbox/counts", &[("folder", "INBOX")])
        .await?;
    assert_eq!(
        counts,
        json!({"counts":[{"id":3,"count":1},{"id":2,"count":2},{"id":1,"count":4}]})
    );
    let drafts = fixture
        .list(
            "/api/inbox/counts",
            &[("collection", "drafts"), ("accountId", "1")],
        )
        .await?;
    assert_eq!(drafts, json!({"counts":[{"id":3,"count":1}]}));

    let bob_page = fixture
        .get("/api/inbox", BOB, &[])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(representatives(&bob_page), [95]);
    let bob_counts: Value = fixture
        .get("/api/inbox/counts", BOB, &[])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(bob_counts, json!({"counts":[]}));

    for (path, query) in [
        ("/api/inbox", vec![("collection", "drafts")]),
        (
            "/api/inbox",
            vec![("folder", "INBOX"), ("collection", "archive")],
        ),
        ("/api/inbox", vec![("timeZone", "not-a-zone")]),
        ("/api/inbox", vec![("unread", "1")]),
        (
            "/api/inbox/members",
            vec![("day", "2026-02-29"), ("bundleTagId", "2")],
        ),
        (
            "/api/inbox/members",
            vec![("day", "2026-03-30"), ("bundleTagId", "2"), ("tagId", "1")],
        ),
    ] {
        let response = fixture.get(path, ALICE, &query).send().await?;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "accepted {path} {query:?}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn cursors_keep_fall_back_days_and_dense_members_stable() -> Result<()> {
    let fixture = Fixture::new().await?;
    let mailbox = fixture.store.mailbox(1).await?;
    let db = &mailbox.db;
    sqlx::raw_sql(r#"
        INSERT INTO tags(id,name,color,description,bundle,position) VALUES (7,'Fixture','blue','',1,1);
        WITH RECURSIVE seq(id) AS (SELECT 100 UNION ALL SELECT id+1 FROM seq WHERE id<254)
        INSERT INTO messages(id,identity,sent_at,subject,from_address,snippet,size,body_cached)
        SELECT id,'bulk:'||id,unixepoch('2026-10-25T10:00:00Z'),'Fixture subject','Synthetic sender','Fixture snippet',12,1 FROM seq;
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at)
        SELECT id,id,10,42,id,sent_at FROM messages;
        INSERT INTO message_tags(message_id,tag_id,source,state)
        SELECT id,7,'manual','accepted' FROM messages WHERE id<=161;
    "#).execute(db).await?;
    for (id, stamp) in [
        (90, "2026-10-24T21:59:59Z"),
        (91, "2026-10-24T22:00:00Z"),
        (92, "2026-10-25T22:59:59Z"),
        (93, "2026-10-25T23:00:00Z"),
    ] {
        put_message(db, id, 10, stamp).await?;
    }
    let group_path = "/api/inbox";
    let member_path = "/api/inbox/members";
    let first = fixture.list(group_path, &[("folder", "INBOX")]).await?;
    assert_eq!(first["days"][0]["day"], "2026-10-26");
    assert_eq!(first["days"][1]["day"], "2026-10-25");
    assert_eq!(first["days"][1]["total"], 157);
    assert_eq!(first["days"][1]["continued"], false);
    assert_eq!(representatives(&first).len(), 50);
    let initial_cursor = first["nextCursor"].as_str().unwrap();
    let members = fixture
        .list(member_path, &[("day", "2026-10-25"), ("bundleTagId", "7")])
        .await?;
    let member_cursor = members["nextCursor"].as_str().unwrap();
    assert_eq!(message_ids(&members).len(), 50);

    put_message(db, 1000, 10, "2026-10-25T03:00:00Z").await?;
    sqlx::query("INSERT INTO message_tags(message_id,tag_id,source,state) VALUES (1000,7,'manual','accepted')")
        .execute(db).await?;
    let mut group_ids = representatives(&first);
    let mut cursor = Some(initial_cursor.to_owned());
    let mut continuation_pages = 0;
    while let Some(next) = cursor.take() {
        let page = fixture
            .list(group_path, &[("folder", "INBOX"), ("cursor", &next)])
            .await?;
        let ids = representatives(&page);
        assert!(!ids.is_empty());
        assert!(ids.len() <= 50);
        if page["days"][0]["day"] == "2026-10-25" {
            assert_eq!(page["days"][0]["total"], 157);
            assert_eq!(page["days"][0]["continued"], true);
        }
        group_ids.extend(ids);
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        continuation_pages += 1;
        assert!(continuation_pages <= 4, "cursor failed to advance");
    }
    let expected: Vec<_> = [93, 92]
        .into_iter()
        .chain((161..=254).rev())
        .chain([91, 90])
        .collect();
    assert_eq!(group_ids, expected);

    let next_members = fixture
        .list(
            member_path,
            &[
                ("day", "2026-10-25"),
                ("bundleTagId", "7"),
                ("cursor", member_cursor),
            ],
        )
        .await?;
    let all_members: Vec<_> = message_ids(&members)
        .into_iter()
        .chain(message_ids(&next_members))
        .collect();
    assert_eq!(all_members, (100..=161).rev().collect::<Vec<_>>());
    assert!(next_members["nextCursor"].is_null());

    let mut forged: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(initial_cursor)?)?;
    forged["position"]["sent_at"] = json!(0);
    let forged = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged)?);
    for (session, path, query) in [
        (ALICE, group_path, vec![("cursor", "invalid*")]),
        (
            ALICE,
            group_path,
            vec![("folder", "INBOX"), ("cursor", &forged)],
        ),
        (
            ALICE,
            group_path,
            vec![("folder", "Archive"), ("cursor", initial_cursor)],
        ),
        (
            BOB,
            group_path,
            vec![("folder", "INBOX"), ("cursor", initial_cursor)],
        ),
        (
            ALICE,
            group_path,
            vec![
                ("folder", "INBOX"),
                ("cursor", initial_cursor),
                ("timeZone", "UTC"),
            ],
        ),
        (
            ALICE,
            member_path,
            vec![
                ("day", "2026-10-24"),
                ("bundleTagId", "7"),
                ("cursor", member_cursor),
            ],
        ),
    ] {
        assert_eq!(
            fixture.get(path, session, &query).send().await?.status(),
            StatusCode::BAD_REQUEST,
            "accepted {path} {query:?}"
        );
    }

    sqlx::query("UPDATE messages SET subject=replace(hex(zeroblob(280)),'00',char(1)),
        from_address=replace(hex(zeroblob(280)),'00',char(2)),snippet=replace(hex(zeroblob(280)),'00',char(3))")
        .execute(db).await?;
    let grouped = fixture.list(group_path, &[("folder", "INBOX")]).await?;
    let first_group_ids = representatives(&grouped);
    assert!(first_group_ids.len() < 50);
    assert!(serde_json::to_vec(&grouped)?.len() <= 100 * 1024);
    let next = grouped["nextCursor"].as_str().unwrap();
    let next = fixture
        .list(group_path, &[("folder", "INBOX"), ("cursor", next)])
        .await?;
    assert_eq!(representatives(&next)[0], expected[first_group_ids.len()]);
    let member = fixture
        .list(member_path, &[("day", "2026-10-25"), ("bundleTagId", "7")])
        .await?;
    let first_member_ids = message_ids(&member);
    assert!(first_member_ids.len() < 50);
    assert!(serde_json::to_vec(&member)?.len() <= 100 * 1024);
    assert!(member["nextCursor"].is_string());
    Ok(())
}

#[tokio::test]
async fn grouped_members_and_counts_hold_inbox_arrivals_only_while_classification_is_pending()
-> Result<()> {
    let fixture = Fixture::new().await?;
    let mailbox = fixture.store.mailbox(1).await?;
    let db = &mailbox.db;
    sqlx::raw_sql(
        r#"
        INSERT INTO tags(id,name,color,description,bundle) VALUES (1,'Fixture','blue','',1);
        INSERT INTO configuration(key,value) VALUES ('ai.tagging.enabled','true');
    "#,
    )
    .execute(db)
    .await?;
    for (id, stamp) in [
        (1, "2026-11-07T10:00:00Z"),
        (2, "2026-11-07T09:00:00Z"),
        (3, "2026-11-07T08:00:00Z"),
    ] {
        put_message(db, id, 10, stamp).await?;
    }
    sqlx::query(
        "INSERT INTO message_tags(message_id,tag_id,source,state)
        SELECT id,1,'manual','accepted' FROM messages",
    )
    .execute(db)
    .await?;
    let mut tx = db.begin().await?;
    let now = crate::auth::now() / 1000;
    for (id, arrival) in [(1, now), (2, now - 31)] {
        sqlx::query("UPDATE messages SET arrived_at=? WHERE id=?")
            .bind(arrival)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        let target = format!("message:{id}");
        for kind in [Kind::Classify, Kind::Notify] {
            work::enqueue(&mut tx, kind, &target, 1, arrival).await?;
        }
        sqlx::query("UPDATE work SET created_at=? WHERE target=?")
            .bind(arrival)
            .bind(target)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    let group_path = "/api/inbox";
    let member_path = "/api/inbox/members";
    let member_filters = [("day", "2026-11-07"), ("bundleTagId", "1")];
    let held = fixture.list(group_path, &[]).await?;
    assert_eq!(representatives(&held), [2]);
    assert_eq!(held["days"][0]["total"], 2);
    assert_eq!(
        message_ids(&fixture.list(member_path, &member_filters).await?),
        [2, 3]
    );
    assert_eq!(
        fixture.list("/api/inbox/counts", &[]).await?,
        json!({"counts":[{"id":1,"count":2}]})
    );

    sqlx::query("UPDATE work SET state='running' WHERE kind='classify'")
        .execute(db)
        .await?;
    assert_eq!(
        message_ids(&fixture.list(member_path, &member_filters).await?),
        [2, 3]
    );
    sqlx::query("UPDATE work SET state='failed' WHERE kind='classify'")
        .execute(db)
        .await?;
    assert_eq!(
        message_ids(&fixture.list(member_path, &member_filters).await?),
        [1, 2, 3]
    );
    assert_eq!(
        fixture.list("/api/inbox/counts", &[]).await?,
        json!({"counts":[{"id":1,"count":3}]})
    );
    Ok(())
}

#[tokio::test]
async fn inbox_highlights_follow_current_generation_copy_and_sensitive_tags() -> Result<()> {
    let fixture = Fixture::new().await?;
    let mailbox = fixture.store.mailbox(1).await?;
    let db = &mailbox.db;
    put_message(db, 37, 10, "2026-03-30T12:00:00Z").await?;
    sqlx::raw_sql("INSERT INTO configuration(key,value) VALUES ('ai.highlights.enabled','true'),('ai.highlights.generation','2');
        INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES (11,1,'Archive','Archive','archive',42);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at)
            SELECT 92,id,11,42,1,sent_at FROM messages WHERE id=37;")
        .execute(db).await?;
    sqlx::query(
        "INSERT INTO highlights(message_id,extractor_revision,model_generation,model_facts)
                 VALUES(37,?,2,?)",
    )
    .bind(highlights::REVISION)
    .bind(sqlx::types::Json(
        json!([{"kind":"shipment","source":"ai","confidence":"supported",
            "evidence":["line 1"],"carrier":"Fixture","status":"Shipped"}]),
    ))
    .execute(db)
    .await?;
    let card = async |query: &[(&str, &str)]| -> Result<Value> {
        let page = fixture.list("/api/inbox", query).await?;
        Ok(page["days"][0]["rows"][0]["message"].clone())
    };
    let inbox = card(&[]).await?;
    assert_eq!(inbox["highlights"][0]["kind"], "shipment");
    let archive = card(&[("collection", "archive")]).await?;
    assert_eq!(archive["placementId"], 92);
    assert_eq!(archive["id"], inbox["id"]);
    assert!(archive.get("highlights").is_none());
    sqlx::query("UPDATE configuration SET value='3' WHERE key='ai.highlights.generation'")
        .execute(db)
        .await?;
    assert!(card(&[]).await?.get("highlights").is_none());
    sqlx::raw_sql(
        "UPDATE highlights SET model_generation=3;
        INSERT INTO tags(id,name,color) VALUES(1,'Health','blue');
        INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(37,1,'manual','accepted');",
    )
    .execute(db)
    .await?;
    assert!(card(&[]).await?.get("highlights").is_none());
    Ok(())
}
