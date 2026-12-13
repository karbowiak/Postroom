use super::*;
use crate::storage::token_digest;

/// A synthetic user with one session and one desktop device, and a calendar.
async fn setup() -> (tempfile::TempDir, Store, SqlitePool) {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(root.path().to_owned()).await.unwrap();
    let at = auth::now();
    sqlx::query(
        "INSERT INTO users (id,email,role,password_hash,password_changed_at,created_at)
         VALUES (1,'alarms@example.test','user','$argon2id$fixture',?,?)",
    )
    .bind(at)
    .bind(at)
    .execute(&store.server)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO sessions (id,user_id,token_digest,created_at,rotated_at,last_seen_at,expires_at,user_agent)
         VALUES ('session-1',1,?,?,?,?,?,'Postroom desktop')",
    )
    .bind(token_digest("session-token"))
    .bind(at)
    .bind(at)
    .bind(at)
    .bind(at + 3_600_000)
    .execute(&store.server)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO push_devices(id,user_id,session_id,transport,credentials,preview,always_notify,created_at,generation)
         VALUES (?,1,'session-1','desktop',x'',1,0,0,'synthetic')",
    )
    .bind("d".repeat(64))
    .execute(&store.server)
    .await
    .unwrap();
    let db = store.mailbox(1).await.unwrap().db.clone();
    sqlx::raw_sql(
        "INSERT INTO accounts(id,type,label) VALUES (1,'caldav','Calendar');
         INSERT INTO collections(id,account_id,kind,url,name,writable) VALUES (1,1,'calendar','/cal/','Personal',1);",
    )
    .execute(&db)
    .await
    .unwrap();
    (root, store, db)
}

fn utc(seconds: i64) -> String {
    Timestamp::from_second(seconds)
        .unwrap()
        .strftime("%Y%m%dT%H%M%SZ")
        .to_string()
}

/// An event 10 minutes from `now` (Unix seconds), lasting half an hour, with these TRIGGER lines.
async fn event(db: &SqlitePool, now: i64, etag: &str, triggers: &[&str]) {
    let alarms: String = triggers
        .iter()
        .map(|trigger| format!("BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Dentist\r\n{trigger}\r\nEND:VALARM\r\n"))
        .collect();
    let raw = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:dentist@example.test\r\nSUMMARY:Dentist\r\n\
         LOCATION:Dental clinic\r\nDTSTART:{}\r\nDTEND:{}\r\n{alarms}END:VEVENT\r\nEND:VCALENDAR\r\n",
        utc(now + 600),
        utc(now + 2400),
    );
    sqlx::query(
        "INSERT INTO items(id,collection_id,url,etag,raw,summary) VALUES (1,1,'/cal/dentist.ics',?,?,?)
         ON CONFLICT(id) DO UPDATE SET etag=excluded.etag,raw=excluded.raw",
    )
    .bind(etag)
    .bind(raw)
    .bind(r#"{"title":"Dentist","uid":"dentist@example.test","fields":{"kind":"calendar","component":"VEVENT"}}"#)
    .execute(db)
    .await
    .unwrap();
}

async fn scheduled(db: &SqlitePool) -> Vec<(i64, bool)> {
    sqlx::query_as("SELECT fire_at,fired_at IS NOT NULL FROM event_alarms ORDER BY fire_at")
        .fetch_all(db)
        .await
        .unwrap()
}

async fn notices(store: &Store) -> Vec<String> {
    sqlx::query_scalar("SELECT notice FROM push_deliveries ORDER BY available_at")
        .fetch_all(&store.server)
        .await
        .unwrap()
}

#[tokio::test]
async fn due_alerts_become_notices_once_and_changed_ones_fire_again() {
    let (_root, store, db) = setup().await;
    let at = auth::now();
    let now = at / 1000;
    // Ten minutes before (due now), at the end (later), and an hour before (too late to fire).
    event(
        &db,
        now,
        "\"1\"",
        &[
            "TRIGGER:-PT10M",
            "TRIGGER;RELATED=END:PT0S",
            "TRIGGER:-PT1H",
        ],
    )
    .await;
    refresh(&db, at).await.unwrap();
    assert_eq!(
        scheduled(&db).await,
        [
            ((now + 600 - 600) * 1000, false),
            ((now + 2400) * 1000, false)
        ]
    );

    fire(&store, 1, &db, at).await.unwrap();
    let shown = notices(&store).await;
    assert_eq!(shown.len(), 1);
    let notice: serde_json::Value = serde_json::from_str(&shown[0]).unwrap();
    assert_eq!(notice["title"], "Dentist");
    assert!(
        notice["body"]
            .as_str()
            .unwrap()
            .ends_with(" · Dental clinic"),
        "{notice}"
    );
    assert!(
        notice["url"]
            .as_str()
            .unwrap()
            .starts_with("/calendar/1%3A"),
        "{notice}"
    );
    // It fires once, and nothing changed: the schedule stays as it was.
    fire(&store, 1, &db, at + 1000).await.unwrap();
    refresh(&db, at + 1000).await.unwrap();
    assert_eq!(notices(&store).await.len(), 1);
    assert_eq!(
        scheduled(&db).await,
        [((now) * 1000, true), ((now + 2400) * 1000, false)]
    );

    // Moved to five minutes before: a new alert, while the fired one stays fired.
    event(
        &db,
        now,
        "\"2\"",
        &["TRIGGER:-PT5M", "TRIGGER;RELATED=END:PT0S"],
    )
    .await;
    refresh(&db, at + 2000).await.unwrap();
    assert_eq!(
        scheduled(&db).await,
        [
            (now * 1000, true),
            ((now + 300) * 1000, false),
            ((now + 2400) * 1000, false)
        ]
    );
}

#[test]
fn alerts_fire_before_the_start_after_the_end_or_at_a_time() {
    let alert = |offset, from_end, at: Option<&str>| Alert {
        offset,
        from_end,
        at: at.map(str::to_owned),
    };
    assert_eq!(
        fires(&alert(Some(-600), false, None), 10_000, 20_000),
        Some(9_400)
    );
    assert_eq!(
        fires(&alert(Some(0), true, None), 10_000, 20_000),
        Some(20_000)
    );
    assert_eq!(
        fires(
            &alert(None, false, Some("1970-01-01T01:00:00Z")),
            10_000,
            20_000
        ),
        Some(3_600)
    );
    // An all-day event's midnight is the user's: in Copenhagen, an hour before UTC's in winter.
    assert_eq!(
        instant("Europe/Copenhagen", 86_400 * 3, true),
        Some(86_400 * 3 - 3_600)
    );
    assert_eq!(instant("UTC", 86_400 * 3, false), Some(86_400 * 3));
}
