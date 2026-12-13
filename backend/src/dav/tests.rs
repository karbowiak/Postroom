use super::{
    Kind,
    calendar::{duration, exclude},
    content,
};

#[tokio::test]
async fn due_sync_uses_account_intervals_and_deduplicates_jobs_per_user() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = crate::storage::Store::open(root.path().to_owned()).await?;
    let queue = riverqueue::Client::builder(store.server.clone()).build()?;
    sqlx::query(
        "INSERT INTO users(id,email,role,password_hash,password_changed_at,created_at)
                 VALUES (1,'first@example.test','user','$argon2id$fixture',0,0),
                        (2,'second@example.test','user','$argon2id$fixture',0,0)",
    )
    .execute(&store.server)
    .await?;
    let mailbox = store.mailbox(1).await?;
    sqlx::query("INSERT INTO configuration(key,value) VALUES ('calendar.syncIntervalMinutes','0')")
        .execute(&mailbox.db)
        .await?;
    sqlx::query(
        "INSERT INTO accounts(id,type,label,last_attempt_at,next_sync_at,sync_interval_seconds)
         VALUES (1,'caldav','First discovery',NULL,0,NULL), (2,'carddav','Manual',1,0,NULL),
                (3,'caldav','Edited',1,-1,NULL), (4,'carddav','Override',1,0,60),
                (5,'caldav','Future',1,unixepoch()+600,60), (6,'nextcloud','Parent',NULL,0,NULL)",
    )
    .execute(&mailbox.db)
    .await?;
    let other = store.mailbox(2).await?;
    sqlx::query("INSERT INTO accounts(id,type,label) VALUES (1,'carddav','Contacts')")
        .execute(&other.db)
        .await?;
    assert_eq!(super::enqueue_due(&store, &queue).await?, 4);
    assert_eq!(super::enqueue_due(&store, &queue).await?, 0);
    let jobs: Vec<(i64, i64)> =
        sqlx::query_as("SELECT user_id,account_id FROM job_runs ORDER BY user_id,account_id")
            .fetch_all(&store.server)
            .await?;
    assert_eq!(jobs, [(1, 1), (1, 3), (1, 4), (2, 1)]);
    Ok(())
}

#[test]
fn calendar_projection_retains_original_time_values_and_selects_the_series() {
    let calendar = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:series\r\nRECURRENCE-ID:20261208T090000\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:series\r\nSUMMARY:Project\r\n  review\r\nDTSTART;TZID=Europe/Copenhagen:20261207T090000\r\nDTEND;TZID=Europe/Copenhagen:20261207T100000\r\nLOCATION:Café\\, upstairs\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let (summary, search) = content::project(Kind::Caldav, calendar).unwrap();
    let summary = serde_json::to_value(summary).unwrap();
    assert_eq!(summary["title"], "Project review");
    assert_eq!(summary["fields"]["start"]["tzid"], "Europe/Copenhagen");
    assert_eq!(summary["fields"]["start"]["value"], "20261207T090000");
    assert_eq!(summary["fields"]["end"]["value"], "20261207T100000");
    assert_eq!(summary["fields"]["recurring"], true);
    assert!(search.contains("café, upstairs"));
}

#[test]
fn occurrence_delete_rejects_an_event_that_does_not_repeat() {
    let event = |rule: &str| {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:single@example.test\r\nDTSTART:20270327T080000Z\r\nDTEND:20270327T090000Z\r\n{rule}SUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        )
    };
    let error = exclude(&event(""), "2027-03-27T08:00:00Z").unwrap_err();
    assert_eq!(error.0, axum::http::StatusCode::BAD_REQUEST);
    let Ok(excluded) = exclude(&event("RRULE:FREQ=DAILY\r\n"), "2027-03-28T08:00:00Z") else {
        panic!("a repeating event excludes one occurrence");
    };
    assert!(excluded.contains("EXDATE:20270328T080000Z"));
    assert!(excluded.contains("RRULE:FREQ=DAILY"));
}

#[test]
fn vcard_projection_unfolds_and_indexes_grouped_and_parameterized_fields() {
    let card = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:contact\r\nFN:Åse Example\r\nitem1.EMAIL;TYPE=work:ase@exam\r\n ple.test\r\nTEL;TYPE=\"tel:voice\":+45 12 34 56 78\r\nEND:VCARD\r\n";
    let (summary, search) = content::project(Kind::Carddav, card).unwrap();
    let cached: serde_json::Value = serde_json::from_str(&summary.cached_json().unwrap()).unwrap();
    assert_eq!(cached["contact_list"]["hasPhoto"], false);
    let summary = serde_json::to_value(summary).unwrap();
    assert!(summary.get("contact_list").is_none());
    assert_eq!(summary["title"], "Åse Example");
    assert_eq!(summary["fields"]["emails"][0], "ase@example.test");
    assert_eq!(summary["fields"]["phones"][0], "+45 12 34 56 78");
    assert!(search.contains("åse example"));
}

#[test]
fn rejects_truncated_mismatched_and_wrong_kind_objects() {
    let truncated = "BEGIN:VCARD\nVERSION:4.0\nFN:Example\n";
    assert!(content::project(Kind::Carddav, truncated).is_err());
    assert!(content::project(Kind::Carddav, &format!("{truncated}END:VEVENT")).is_err());
    assert!(content::project(Kind::Caldav, &format!("{truncated}END:VCARD")).is_err());
}

#[test]
fn event_durations_follow_the_rfc_5545_grammar() {
    for (value, seconds) in [
        ("PT0S", 0),
        ("P1D", 86400),
        ("+P2W", 2 * 604800),
        ("PT1H30M", 5400),
        ("PT90M", 5400),
        ("P1DT2H3M4S", 86400 + 7384),
        ("PT1H5S", 3605),
    ] {
        assert_eq!(duration(value).unwrap(), seconds, "{value}");
    }
    for value in [
        "",
        "P",
        "PT",
        "P1DT",
        "P5M",
        "P1Y",
        "P1W2D",
        "P1WT1H",
        "PT1M1H",
        "PT1H1H",
        "PTH",
        "P1H",
        "1D",
        "-P1D",
        "pt1h",
        "PT1.5H",
        "PT٣H",
        "P99999999999999999999D",
        "P36601D",
    ] {
        assert!(duration(value).is_err(), "{value}");
    }
}
