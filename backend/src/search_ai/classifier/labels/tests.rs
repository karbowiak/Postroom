use super::*;

use anyhow::Result;

pub(super) async fn fixture() -> Result<(tempfile::TempDir, Store, SqlitePool)> {
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().into()).await?;
    store.provision("alice").await?;
    store.provision("bob").await?;
    let db = store.mailbox(1).await?.db.clone();
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,label,created_at) VALUES (1,'mail','fixture',0),(2,'mail','second',0);
        INSERT INTO folders(id,account_id,path,name,selectable,uid_validity)
        VALUES(1,1,'INBOX','INBOX',1,42),(2,2,'INBOX','INBOX',1,42),(3,1,'Archive','Archive',1,43);
        INSERT INTO messages(id,identity,subject,from_address,text,size,body_cached)
        VALUES(21,'same','Example','sender@example.test','Body',5,1),(24,'other','Other','other@example.test','Other',5,1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen,keywords)
        VALUES(21,21,1,42,10,1,'["category","Category"]'),(22,21,2,42,10,0,'["Category"]'),
              (23,21,3,43,11,0,'[]'),(24,24,1,42,12,0,'[]');
        INSERT INTO tags(id,name,color,description,position) VALUES(1,'Reading','blue','',1),(2,'Receipts','teal','',2);
    "#).execute(&db).await?;
    Ok((temp, store, db))
}

pub(super) fn api<T>(result: Result<T, ApiError>) -> Result<T> {
    result.map_err(|err| anyhow::anyhow!("{} {}", err.0, err.1))
}

pub(super) async fn change(db: &SqlitePool, messages: &[i64], action: &str) -> Result<()> {
    let input = serde_json::from_value(
        serde_json::json!({"messageIds": messages, "tagId": 1, "action": action}),
    )?;
    api(super::super::tags::change_tags(db, input).await)?;
    Ok(())
}

#[tokio::test]
async fn selection_distinguishes_shared_local_identities_and_service_scoped_keywords() -> Result<()>
{
    let (_temp, store, db) = fixture().await?;
    change(&db, &[21, 21], "accept").await?;
    sqlx::query(
        "INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(24,2,'ai','suggested')",
    )
    .execute(&db)
    .await?;
    let result = api(selection(&db, vec![21, 21, 24]).await)?;
    assert_eq!(result.total, 2);
    assert_eq!((result.tags[0].selected, result.tags[1].suggested), (1, 1));
    assert_eq!(result.provider_labels.len(), 2);
    assert_eq!(
        (
            result.provider_labels[0].mail_account_id,
            result.provider_labels[0].selected,
            result.provider_labels[0].total
        ),
        (1, 1, 2)
    );
    assert_eq!(
        (
            result.provider_labels[1].mail_account_id,
            result.provider_labels[1].selected,
            result.provider_labels[1].total
        ),
        (2, 1, 1)
    );
    assert!(
        result
            .provider_labels
            .iter()
            .all(|label| label.keyword.eq_ignore_ascii_case("category"))
    );
    let bob = store.mailbox(2).await?;
    assert_eq!(
        selection(&bob.db, vec![21]).await.err().unwrap().0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        selection(&db, vec![21, 0]).await.err().unwrap().0,
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn mirroring_switches_while_a_sync_holds_the_account() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let _sync = crate::imap::SyncLock::try_acquire(&store, 1, 1)?.expect("sync lock");
    let started = std::time::Instant::now();
    assert!(api(set_mirroring(&store, 1, 1, true).await)?.enabled);
    assert!(!api(set_mirroring(&store, 1, 1, false).await)?.enabled);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    let enabled: bool = sqlx::query_scalar("SELECT keyword_mirroring FROM accounts WHERE id=1")
        .fetch_one(&db)
        .await?;
    assert!(!enabled);
    Ok(())
}

#[tokio::test]
async fn opt_in_queues_only_selected_services_and_preserves_a_keyword_across_rename() -> Result<()>
{
    use super::super::tags;

    let (_temp, store, db) = fixture().await?;
    change(&db, &[21], "apply").await?;
    assert_eq!(
        api(mirroring(&mut *db.acquire().await?, Some(1)).await)?[0].pending,
        0
    );
    api(set_mirroring(&store, 1, 1, true).await)?;
    change(&db, &[21], "apply").await?;
    let targets: Vec<String> =
        sqlx::query_scalar("SELECT target FROM work WHERE kind='keyword' ORDER BY target")
            .fetch_all(&db)
            .await?;
    assert_eq!(targets, ["placement:21:tag:1", "placement:23:tag:1"]);
    let keyword: String = sqlx::query_scalar("SELECT mirror_keyword FROM tags WHERE id=1")
        .fetch_one(&db)
        .await?;
    assert_eq!(keyword, "postroom-reading");
    api(tags::save_tag(
        &db,
        Some(1),
        serde_json::from_value(serde_json::json!({"name":"Renamed","color":"sky"}))?,
    )
    .await)?;
    change(&db, &[21], "remove").await?;
    assert_eq!(
        tags::delete_unused_tag(&db, 1).await.err().unwrap().0,
        StatusCode::CONFLICT
    );
    api(set_mirroring(&store, 1, 1, false).await)?;
    sqlx::query("UPDATE placements SET keywords=json_array(?) WHERE id=22")
        .bind(keyword.to_ascii_lowercase())
        .execute(&db)
        .await?;
    assert_eq!(
        tags::delete_unused_tag(&db, 1).await.err().unwrap().0,
        StatusCode::CONFLICT
    );
    sqlx::query("UPDATE placements SET keywords='[]' WHERE id=22")
        .execute(&db)
        .await?;
    api(tags::delete_unused_tag(&db, 1).await)?;
    Ok(())
}

#[tokio::test]
async fn tag_order_requires_a_complete_permutation_of_the_current_snapshot() -> Result<()> {
    use super::super::tags;

    let (_temp, _store, db) = fixture().await?;
    let parse = |before: Vec<i64>, order: Vec<i64>| {
        serde_json::from_value(serde_json::json!({"previousOrder":before,"order":order})).unwrap()
    };
    let revision: i64 = sqlx::query_scalar(
        "SELECT coalesce((SELECT value+0 FROM configuration WHERE key='ai.tagging.generation'),1)",
    )
    .fetch_one(&db)
    .await?;
    assert_eq!(
        tags::reorder_tags(&db, parse(vec![1, 2], vec![2, 2]))
            .await
            .err()
            .unwrap()
            .0,
        StatusCode::BAD_REQUEST
    );
    api(tags::reorder_tags(&db, parse(vec![1, 2], vec![2, 1])).await)?;
    assert_eq!(
        tags::reorder_tags(&db, parse(vec![1, 2], vec![2, 1]))
            .await
            .err()
            .unwrap()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        api(tags::list_tags(&db).await)?
            .iter()
            .map(|tag| tag.id)
            .collect::<Vec<_>>(),
        [2, 1]
    );
    let new_revision: i64 = sqlx::query_scalar(
        "SELECT coalesce((SELECT value+0 FROM configuration WHERE key='ai.tagging.generation'),1)",
    )
    .fetch_one(&db)
    .await?;
    assert_eq!(new_revision, revision);
    Ok(())
}

#[test]
fn every_keyword_format_names_its_tag_by_slug() {
    assert_eq!(keyword_slug("Action needed!"), "action-needed");
    assert_eq!(tag_name("action-needed"), "Action needed");
    for (keyword, slug) in [
        ("postroom-newsletters", ("newsletters", false)),
        ("postroom-newsletters-4", ("newsletters", false)),
        (
            "Postroom-Action-neede-7a187c4983884999ab40a8b8",
            ("action-neede", true),
        ),
    ] {
        assert_eq!(canonical_slug(keyword), Some((slug.0.to_owned(), slug.1)));
    }
    assert_eq!(canonical_slug("$Junk"), None);
    assert!(is_alias("postroom-newsletters-4", "postroom-newsletters"));
    assert!(is_alias(
        "postroom-action-neede-7a187c4983884999ab40a8b8",
        "postroom-action-needed"
    ));
    assert!(!is_alias("postroom-newsletters", "postroom-newsletters"));
    assert!(!is_alias("postroom-news-4", "postroom-newsletters"));
    // A clash between two tags' slugs is told apart by +n, never by a hyphenated number.
    assert!(!is_alias("postroom-work", "postroom-work+2"));
}

#[tokio::test]
async fn mirroring_reads_postroom_keywords_back_as_tags_and_queues_old_formats() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    sqlx::raw_sql(
        r#"UPDATE placements SET keywords='["postroom-reading-4"]' WHERE id=21;
           UPDATE placements SET keywords='["postroom-travel-3"]' WHERE id=24;"#,
    )
    .execute(&db)
    .await?;
    // Without keyword mirroring the server's keywords stay as they are.
    assert_eq!(adopt_keywords(&db, 1).await?, 0);
    sqlx::query("UPDATE accounts SET keyword_mirroring=1 WHERE id=1")
        .execute(&db)
        .await?;
    assert_eq!(adopt_keywords(&db, 1).await?, 2);
    let tags: Vec<(String, String)> = sqlx::query_as(
        "SELECT name,mirror_keyword FROM tags WHERE mirror_keyword IS NOT NULL ORDER BY id",
    )
    .fetch_all(&db)
    .await?;
    assert_eq!(
        tags,
        [
            ("Reading".into(), "postroom-reading".into()),
            ("Travel".into(), "postroom-travel".into())
        ]
    );
    let applied: Vec<(i64, String)> = sqlx::query_as(
        "SELECT mt.message_id,t.name FROM message_tags mt JOIN tags t ON t.id=mt.tag_id
         WHERE mt.state='accepted' ORDER BY mt.message_id",
    )
    .fetch_all(&db)
    .await?;
    assert_eq!(applied, [(21, "Reading".into()), (24, "Travel".into())]);
    // Copies carrying an older format are queued, so the mirror writes the current keyword.
    let targets: Vec<String> =
        sqlx::query_scalar("SELECT target FROM work WHERE kind='keyword' ORDER BY target")
            .fetch_all(&db)
            .await?;
    assert_eq!(
        targets,
        [
            "placement:21:tag:1",
            "placement:23:tag:1",
            "placement:24:tag:3"
        ]
    );
    // A tag rejected on a message is not applied again from its keyword.
    sqlx::raw_sql(
        "DELETE FROM work; UPDATE message_tags SET state='rejected' WHERE message_id=21;",
    )
    .execute(&db)
    .await?;
    adopt_keywords(&db, 1).await?;
    let state: String =
        sqlx::query_scalar("SELECT state FROM message_tags WHERE message_id=21 AND tag_id=1")
            .fetch_one(&db)
            .await?;
    assert_eq!(state, "rejected");
    Ok(())
}
