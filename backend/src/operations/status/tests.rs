use anyhow::Result;
use axum::http::{StatusCode, header};
use serde_json::{Value, json};

use super::*;
use crate::storage::{Store, token_digest};

const ALICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOB: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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
        for (user, token, name) in [(1_i64, ALICE, "Alice Fixture"), (2, BOB, "Bob Fixture")] {
            let identity = format!("status-{user}@example.test");
            sqlx::query(
                "INSERT INTO users(id,email,name,role,password_hash,password_changed_at,created_at)
                VALUES(?,?,?,'user','$argon2id$fixture',0,0)",
            )
            .bind(user)
            .bind(&identity)
            .bind(name)
            .execute(&store.server)
            .await?;
            let at = auth::now();
            sqlx::query("INSERT INTO sessions(id,user_id,token_digest,created_at,rotated_at,last_seen_at,expires_at,user_agent)
                VALUES(?,?,?,?,?,?,?,'fixture')")
                .bind(&identity).bind(user).bind(token_digest(token)).bind(at).bind(at).bind(at).bind(at+120_000)
                .execute(&store.server).await?;
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        auth::validate_config(address)?;
        let queue = riverqueue::Client::builder(store.server.clone()).build()?;
        let router = crate::api::router(Server {
            store: store.clone(),
            queue,
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let client = reqwest::Client::builder().no_proxy().build()?;
        Ok(Self {
            _root: root,
            store,
            base: format!("http://{address}"),
            client,
            server,
        })
    }

    async fn read(&self, path: &str, session: &str) -> Result<Value> {
        let response = self
            .client
            .get(format!("{}{path}", self.base))
            .header(header::COOKIE, format!("imapmcp_session={session}"))
            .send()
            .await?;
        let code = response.status();
        let value: Value = response.json().await?;
        assert_eq!(code, StatusCode::OK, "{path} returned {value}");
        Ok(value)
    }
}

#[tokio::test]
async fn empty_status_preserves_counts_and_publishes_nullable_fields_in_the_merged_contract()
-> Result<()> {
    let fixture = Fixture::new().await?;
    let no_session = fixture
        .client
        .get(format!("{}/api/status", fixture.base))
        .send()
        .await?;
    assert_eq!(no_session.status(), StatusCode::UNAUTHORIZED);
    let empty = fixture.read("/api/status", ALICE).await?;
    assert_eq!(empty["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        empty["account"],
        json!({"id":1,"email":"status-1@example.test","name":"Alice Fixture"})
    );
    assert!(
        empty["serverTime"]
            .as_str()
            .unwrap()
            .parse::<jiff::Timestamp>()
            .is_ok()
    );
    for field in [
        "accounts",
        "folders",
        "indexedMessages",
        "unreadMessages",
        "visibleMessages",
        "visibleUnreadMessages",
        "remoteMessages",
    ] {
        assert_eq!(
            empty["mail"][field], 0,
            "unexpected first-run value for {field}"
        );
    }
    assert_eq!(empty["mail"]["mailAccounts"], json!([]));
    assert_eq!(empty["mail"]["mailboxes"], json!([]));
    assert_eq!(empty["mail"]["queues"], json!({"drafts":0,"outbox":0}));
    assert_eq!(
        empty["mail"]["live"],
        json!({"state":null,"idling":false,"connected":false})
    );
    for field in ["accounts", "calendars", "addressBooks", "objects"] {
        assert_eq!(empty["groupware"][field], 0);
    }
    for field in ["configured", "calendar", "contacts", "ready"] {
        assert_eq!(empty["groupware"][field], false);
    }
    assert_eq!(empty["groupware"]["preferences"]["syncIntervalMinutes"], 5);
    assert!(empty["groupware"]["preferences"]["defaultCalendarId"].is_null());
    assert_eq!(empty["groupware"]["services"], json!([]));
    assert_eq!(empty["groupware"]["collections"], json!([]));
    assert!(empty["embeddings"].is_object());
    assert_eq!(empty["queue"], json!([]));
    assert_eq!(empty["recentJobs"], json!([]));
    assert_eq!(
        empty["mcp"],
        json!({"url":format!("{}/mcp",auth::public_origin()?),"enabled":false,
        "transport":"streamable_http","authentication":["oauth2_pkce","personal_bearer_token"],"personalTokenConfigured":false})
    );

    let contract = fixture.read("/openapi.json", ALICE).await?;
    let route = &contract["paths"]["/api/status"]["get"];
    let models = &contract["components"]["schemas"];
    assert_eq!(route["operationId"], "getStatus");
    assert_eq!(
        route["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
        "#/components/schemas/UserStatus"
    );
    assert_eq!(
        models["UserStatus"]["properties"]["recentJobs"]["maxItems"],
        30
    );
    assert_eq!(
        models["UserStatus"]["properties"]["serverTime"]["format"],
        "date-time"
    );
    assert_eq!(
        models["MailStatus"]["properties"]["accounts"]["type"],
        "integer"
    );
    assert_eq!(
        models["MailStatus"]["properties"]["folders"]["type"],
        "integer"
    );
    assert_eq!(
        models["MailStatus"]["properties"]["indexedMessages"]["type"],
        "integer"
    );
    let optional = [
        (&models["MailLiveStatus"], "state"),
        (&models["MailAccountStatus"], "lastSyncedAt"),
        (&models["MailboxStatus"], "idleState"),
        (&models["GroupwareServiceStatus"], "nextSyncAt"),
        (&models["GroupwareCollectionStatus"], "lastSyncedAt"),
        (&models["RecentJob"], "finalizedAt"),
    ];
    for (model, property) in optional {
        let properties = model
            .get("properties")
            .or_else(|| {
                model["allOf"]
                    .as_array()?
                    .iter()
                    .find_map(|component| component.get("properties"))
            })
            .unwrap();
        let schema = properties
            .get(property)
            .unwrap_or_else(|| panic!("missing {property} in {model}"));
        assert!(
            schema.to_string().contains("\"null\""),
            "non-nullable {property}: {schema}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn workspace_snapshots_distinguish_held_counts_live_observations_and_refresh_settings()
-> Result<()> {
    let fixture = Fixture::new().await?;
    let mailbox = fixture.store.mailbox(1).await?;
    let db = &mailbox.db;
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,provider,label,email,host,port,security,username,secret,
          last_attempt_at,last_synced_at,last_error,idle_state,idle_checked_at)
        VALUES(1,'mail','imap','Main Mail','mail@example.test','private-imap.example.test',993,'tls','private-login-main',X'00',
                100,90,'private-imap-diagnostic','idle',unixepoch()-15),
              (2,'mail','imap','','stale@example.test','private-imap.example.test',993,'tls','private-login-stale',X'00',
                NULL,NULL,NULL,'idle',unixepoch()-120),
              (3,'mail','imap','Polling','poll@example.test','private-imap.example.test',993,'tls','private-login-poll',X'00',
                NULL,NULL,NULL,'polling',unixepoch()-330),
              (4,'mail','imap','Expired','expired@example.test','private-imap.example.test',993,'tls','private-login-expired',X'00',
                NULL,NULL,NULL,'polling',unixepoch()-450),
              (5,'mail','imap','Offline','offline@example.test','private-imap.example.test',993,'tls','private-login-offline',X'00',
                NULL,NULL,NULL,'disconnected',unixepoch()-15);
        INSERT INTO folders(id,account_id,path,name,delimiter,selectable,role,special_use,uid_validity,message_count,synced_at)
        VALUES(11,1,'INBOX','INBOX','/',1,'inbox',NULL,42,19,80),
              (12,1,'Archive','Archive','/',1,'archive','archive',43,6,85),
              (21,2,'INBOX','INBOX','.',1,'inbox',NULL,42,10,75),
              (31,3,'Future','Future',NULL,0,NULL,NULL,NULL,0,NULL);
        INSERT INTO folder_watches(peer,folder_id,expires_at) VALUES('fixture-peer',12,unixepoch()+45);
        INSERT INTO messages(id,identity,subject,from_address,size) VALUES
          (11,'held','Held','f@example.test',12),(12,'visible','Visible','f@example.test',12),
          (13,'archived','Archived','f@example.test',12),(21,'other','Other service','f@example.test',12);
        UPDATE messages SET body_cached=1 WHERE id=11;
        INSERT INTO placements(message_id,folder_id,uid_validity,uid,seen) VALUES
          (11,11,42,11,0),(12,11,42,12,1),(13,12,43,13,0),(21,21,42,21,0);
        INSERT INTO configuration(key,value,updated_at) VALUES ('ai.tagging.enabled','true',0),
          ('calendar.syncIntervalMinutes','15',0),('calendar.defaultCalendar','1',0),
          ('calendar.defaultAddressBook','2',0),('calendar.eventMaps','false',0);
        INSERT INTO tags(name,color,description) VALUES('Status hold','blue','Fixture');
        INSERT INTO work(kind,target,generation) VALUES ('classify','message:11',1),('notify','message:11',0);
        INSERT INTO accounts(id,type,label,url) VALUES(15,'nextcloud','Cloud','https://private-dav.example.test/nextcloud');
        INSERT INTO accounts(id,type,label,url,secret,sync_interval_seconds,next_sync_at,last_attempt_at,last_synced_at,last_error,parent_id)
        VALUES(16,'caldav','Work calendar','https://private-dav.example.test/work',X'00',NULL,unixepoch()+350,110,100,'private-dav-diagnostic',15),
              (17,'carddav','Contacts','https://private-dav.example.test/people',X'00',60,unixepoch()-60,100,NULL,NULL,NULL),
              (18,'caldav','Initial sync','https://private-dav.example.test/initial',X'00',NULL,0,NULL,NULL,NULL,NULL);
        INSERT INTO collections(id,account_id,kind,url,name,writable,last_synced_at,last_error) VALUES
            (1,16,'calendar','work/calendar','Personal calendar',1,99,'private-collection-diagnostic'),
            (2,17,'address_book','people/contacts','Address book',0,NULL,NULL);
        INSERT INTO items(collection_id,url,raw,summary,search_text)
            VALUES(1,'work/calendar/event','private-calendar-body','{}','');
    "#).execute(db).await?;

    let response = fixture.read("/api/status", ALICE).await?;
    let mail = &response["mail"];
    assert_eq!(mail["accounts"], 5);
    assert_eq!(mail["folders"], 4);
    assert_eq!(mail["indexedMessages"], 4);
    assert_eq!(mail["visibleMessages"], 3);
    assert_eq!(mail["unreadMessages"], 3);
    assert_eq!(mail["visibleUnreadMessages"], 2);
    assert_eq!(mail["remoteMessages"], 35);
    assert_eq!(
        mail["live"],
        json!({"state":"idle","connected":true,"idling":true})
    );
    assert_eq!(
        mail["mailAccounts"][0],
        json!({
            "id":1,"provider":"imap","label":"Main Mail","email":"mail@example.test","indexed":3,"unread":2,
            "visibleIndexed":2,"visibleUnread":1,"remoteCount":25,"lastAttemptAt":100,"lastSyncedAt":90,
            "lastSyncFailed":true,"idleState":"idle"
        })
    );
    assert_eq!(mail["mailAccounts"][1]["label"], "stale@example.test");
    assert!(mail["mailAccounts"][1]["idleState"].is_null());
    assert_eq!(mail["mailAccounts"][2]["idleState"], "polling");
    assert!(mail["mailAccounts"][3]["idleState"].is_null());
    assert_eq!(mail["mailAccounts"][4]["idleState"], "disconnected");
    assert_eq!(
        mail["mailboxes"][0],
        json!({
            "id":11,"mailAccountId":1,"path":"INBOX","delimiter":"/","selectable":true,"role":"inbox","specialUse":null,
            "indexed":2,"unread":1,"visibleIndexed":1,"visibleUnread":0,"remoteCount":19,"lastSyncedAt":80,"idleState":"idle"
        })
    );
    assert_eq!(mail["mailboxes"][1]["role"], "archive");
    assert!(mail["mailboxes"][1]["idleState"].is_null());
    assert!(mail["mailboxes"][2]["idleState"].is_null());
    assert!(mail["mailboxes"][3]["delimiter"].is_null());
    assert_eq!(mail["mailboxes"][3]["selectable"], false);

    let dav = &response["groupware"];
    assert_eq!(dav["accounts"], 3);
    assert_eq!(dav["calendars"], 1);
    assert_eq!(dav["addressBooks"], 1);
    assert_eq!(dav["objects"], 1);
    for property in ["configured", "calendar", "contacts", "ready"] {
        assert_eq!(dav[property], true);
    }
    // The saved address book is read-only. Both endpoints must filter it out.
    let calendar = fixture.read("/api/configuration/calendar", ALICE).await?;
    assert_eq!(
        calendar,
        json!({"defaultCalendar":1,"defaultAddressBook":null,
        "syncIntervalMinutes":15,"eventMaps":false,"timeZone":null,"defaultAlerts":[],"defaultAllDayAlerts":[]})
    );
    assert_eq!(
        dav["preferences"],
        json!({
            "defaultCalendarId":calendar["defaultCalendar"],
            "defaultAddressBookId":calendar["defaultAddressBook"],
            "syncIntervalMinutes":calendar["syncIntervalMinutes"],
            "showEventMaps":calendar["eventMaps"]
        })
    );
    assert_eq!(dav["services"][0]["syncIntervalSeconds"], 900);
    assert_eq!(dav["services"][0]["nextcloudAccountId"], 15);
    assert_eq!(dav["services"][0]["lastSyncFailed"], true);
    assert_eq!(dav["services"][0]["refreshDue"], false);
    assert_eq!(dav["services"][1]["syncIntervalSeconds"], 60);
    assert_eq!(dav["services"][1]["refreshDue"], true);
    assert!(dav["services"][1]["lastSyncedAt"].is_null());
    assert_eq!(dav["services"][2]["refreshDue"], true);
    assert!(dav["services"][2]["nextSyncAt"].is_null());
    assert_eq!(dav["collections"][0]["lastSyncFailed"], true);
    assert!(!response.to_string().contains("private-"));

    sqlx::raw_sql(
        "UPDATE configuration SET value='0' WHERE key='calendar.syncIntervalMinutes';
        UPDATE collections SET writable=1 WHERE id=2;
        UPDATE accounts SET idle_checked_at=unixepoch()-100 WHERE id=1;
        UPDATE work SET created_at=created_at-31 WHERE target='message:11'; UPDATE messages SET arrived_at=arrived_at-31 WHERE id=11;",
    )
    .execute(db)
    .await?;
    let later = fixture.read("/api/status", ALICE).await?;
    // A polling watcher signs in to the server without IDLE: connected, but not idling.
    assert_eq!(
        later["mail"]["live"],
        json!({"state":"polling","connected":true,"idling":false})
    );
    assert_eq!(later["mail"]["visibleMessages"], 4);
    assert_eq!(later["groupware"]["preferences"]["defaultAddressBookId"], 2);
    assert_eq!(later["groupware"]["services"][0]["syncIntervalSeconds"], 0);
    assert_eq!(later["groupware"]["services"][0]["refreshDue"], false);
    assert!(later["groupware"]["services"][0]["nextSyncAt"].is_null());
    assert_eq!(later["groupware"]["services"][2]["refreshDue"], true);
    sqlx::query("UPDATE accounts SET idle_checked_at=unixepoch()-500 WHERE id=3")
        .execute(db)
        .await?;
    assert_eq!(
        fixture.read("/api/status", ALICE).await?["mail"]["live"],
        json!({"state":"disconnected","connected":false,"idling":false})
    );

    let other = fixture.read("/api/status", BOB).await?;
    assert_eq!(other["account"]["id"], 2);
    assert_eq!(other["mail"]["accounts"], 0);
    assert_eq!(other["groupware"]["accounts"], 0);
    assert_eq!(other["groupware"]["services"], json!([]));
    Ok(())
}

#[tokio::test]
async fn recent_jobs_are_bounded_by_tenant_and_mcp_settings_expose_only_public_facts() -> Result<()>
{
    let fixture = Fixture::new().await?;
    sqlx::raw_sql(r#"
        WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id<70)
        INSERT INTO river_job(id,kind,state,attempt,max_attempts,created_at,scheduled_at,attempted_at,finalized_at,args,errors)
        SELECT id,'sync_imap',CASE WHEN id%2=0 THEN 'completed' ELSE 'available' END,
               id%2=0,3,'2026-10-12 10:00:00','2026-10-12T10:01:00Z',
               CASE WHEN id%2=0 THEN '2026-10-12T10:01:02Z' END,
               CASE WHEN id%2=0 THEN '2026-10-12T10:01:03Z' END,
               jsonb('{"user_id":1,"private_arguments":"fixture job secret"}'),jsonb('["fixture job exception"]')
        FROM seq;
        UPDATE river_job SET created_at=unixepoch('2026-10-12 10:00:00'),
            scheduled_at=julianday('2026-10-12 10:01:00') WHERE id=61;
        UPDATE river_job SET kind='sync_dav',args=jsonb('{"service_id":7,"private_arguments":"fixture job secret"}') WHERE id IN (61,69);
        UPDATE river_job SET args=jsonb('{"service_id":8}') WHERE id=60;
        UPDATE river_job SET kind='search_embed' WHERE id=59;
        INSERT INTO job_runs(job_id,user_id,account_id) SELECT id,CASE WHEN id<62 THEN 1 ELSE 2 END,CASE WHEN id IN (61,69) THEN 7 WHEN id=60 THEN 8 END FROM river_job WHERE id<>70;
        UPDATE users SET mcp_enabled=(id=2);
        INSERT INTO personal_tokens(user_id,token_digest,scopes,created_at) VALUES(1,randomblob(32),'mail.read',10);
    "#).execute(&fixture.store.server).await?;
    for (user, label) in [(1, "Alice groupware"), (2, "Bob groupware")] {
        let mailbox = fixture.store.mailbox(user).await?;
        sqlx::query(
            "INSERT INTO accounts(id,type,label,url,secret,sync_interval_seconds)
                     VALUES(7,'caldav',?,'https://dav.example.test/',X'00',900)",
        )
        .bind(label)
        .execute(&mailbox.db)
        .await?;
    }
    let mailbox = fixture.store.mailbox(1).await?;
    sqlx::query("INSERT INTO accounts(id,type,provider,label,email,host,port,security,username,secret)
                 VALUES(8,'mail','imap','Alice mail','alice@example.test','mail.example.test',993,'tls','alice',X'00')")
        .execute(&mailbox.db)
        .await?;
    let alice = fixture.read("/api/status", ALICE).await?;
    assert_eq!(
        alice["queue"],
        json!([{"state":"available","count":31},{"state":"completed","count":30}])
    );
    let recent = alice["recentJobs"].as_array().unwrap();
    assert_eq!(recent.len(), 30);
    assert_eq!(recent[0]["id"], 61);
    assert_eq!(recent[29]["id"], 32);
    assert_eq!(recent[0]["createdAt"], "2026-10-12T10:00:00.000Z");
    assert_eq!(recent[0]["scheduledAt"], "2026-10-12T10:01:00.000Z");
    assert!(recent[0]["attemptedAt"].is_null());
    assert!(recent[0]["finalizedAt"].is_null());
    assert_eq!(recent[1]["finalizedAt"], "2026-10-12T10:01:03.000Z");
    assert_eq!(alice["mcp"]["enabled"], false);
    assert_eq!(alice["mcp"]["personalTokenConfigured"], true);
    let wire = alice.to_string();
    for excluded in [
        "private_arguments",
        "fixture job secret",
        "fixture job exception",
        "token_digest",
        "access_token",
    ] {
        assert!(!wire.contains(excluded), "status exposed {excluded}");
    }
    let bob = fixture.read("/api/status", BOB).await?;
    let bob_ids: Vec<_> = bob["recentJobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|job| job["id"].as_i64().unwrap())
        .collect();
    assert_eq!(bob_ids, (62..70).rev().collect::<Vec<_>>());
    assert_eq!(bob["mcp"]["enabled"], true);
    assert_eq!(bob["mcp"]["personalTokenConfigured"], false);

    let queue = fixture.read("/api/queue", ALICE).await?;
    assert_eq!(queue["counts"], alice["queue"]);
    assert_eq!(queue["jobs"].as_array().unwrap().len(), 50);
    assert_eq!(queue["nextBeforeId"], 12);
    let mut newest = queue["jobs"][0].clone();
    assert_eq!(
        newest.as_object_mut().unwrap().remove("service"),
        Some(json!({
            "id":7,"kind":"caldav","label":"Alice groupware"
        }))
    );
    assert_eq!(newest, recent[0]);
    assert_eq!(
        queue["jobs"][1]["service"],
        json!({"id":8,"kind":"imap","label":"Alice mail"})
    );
    assert!(!queue.to_string().contains("fixture job secret"));
    let first = fixture.read("/api/queue?scope=sync&limit=2", ALICE).await?;
    assert_eq!(first["nextBeforeId"], 60);
    assert_eq!(
        first["jobs"],
        json!(&queue["jobs"].as_array().unwrap()[..2])
    );
    let second = fixture
        .read("/api/queue?scope=sync&limit=1&beforeId=60", ALICE)
        .await?;
    assert_eq!(second["jobs"][0]["id"], 58);
    assert_eq!(second["nextBeforeId"], 58);
    assert_eq!(second["counts"], alice["queue"]);
    let tail = fixture.read("/api/queue?limit=1&beforeId=2", ALICE).await?;
    assert_eq!(tail["jobs"][0]["id"], 1);
    assert!(tail["nextBeforeId"].is_null());
    let other = fixture.read("/api/queue?limit=1", BOB).await?;
    assert_eq!(
        other["jobs"][0]["service"],
        json!({"id":7,"kind":"caldav","label":"Bob groupware"})
    );
    for query in ["limit=0", "limit=51", "scope=send", "beforeId=0"] {
        let response = fixture
            .client
            .get(format!("{}/api/queue?{query}", fixture.base))
            .header(header::COOKIE, format!("imapmcp_session={ALICE}"))
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    Ok(())
}
