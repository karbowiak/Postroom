use anyhow::{Context, Result};
use async_imap::{Client, Session};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex},
    task::JoinHandle,
};

use super::*;
use crate::storage::Store;

async fn fixture() -> Result<(tempfile::TempDir, Store, SqlitePool)> {
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path().into()).await?;
    store.provision("alice").await?;
    store.provision("bob").await?;
    let db = store.mailbox(1).await?.db.clone();
    sqlx::raw_sql(
        r#"INSERT INTO accounts(id,type,label,email,host,port,security,username,secret)
           VALUES(1,'mail','','','example.test',993,'tls','fixture',x'00'),
                 (2,'mail','','','example.test',993,'tls','other',x'00');
           INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity,message_count)
           VALUES(1,1,'INBOX','INBOX',1,'inbox',42,2), (2,1,'Archive','Archive',1,'archive',47,0),
                 (3,1,'Trash','Trash',1,'trash',48,0), (4,1,'Junk','Junk',1,'junk',49,0),
                 (5,2,'Archive','Archive',1,'archive',43,0);
           INSERT INTO messages(id,identity,size,has_attachments) VALUES(101,'test-one',5,1),(102,'test-two',5,0);
           INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(21,101,1,42,10),(22,102,1,42,11),(23,101,2,47,50);
           INSERT INTO tags(id,name,color) VALUES(1,'urgent','red');
           INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(101,1,'manual','accepted');
           INSERT INTO embeddings(message_id,chunk,text,vector,generation) VALUES(101,0,'',x'00000000',1);
           INSERT INTO attachments(message_id,part,content_type,inline,data)
           VALUES(101,0,'application/octet-stream',0,x'01');"#,
    )
    .execute(&db)
    .await?;
    Ok((temp, store, db))
}

fn action(kind: MailActionKind) -> MailActionRequest {
    MailActionRequest {
        action: kind,
        message_ids: vec![21],
        folder: None,
        mail_account_id: None,
        request_id: Uuid::new_v4().to_string(),
    }
}

async fn reserve(db: &SqlitePool, input: &MailActionRequest) -> (String, Vec<Plan>) {
    match journal::reserve(db, input, journal::AccountScope::Source)
        .await
        .ok()
    {
        Some(Reservation::New { id, plans }) => (id, plans),
        _ => panic!("expected new reservation"),
    }
}

async fn peer(
    script: Vec<(&'static str, &'static str)>,
) -> Result<(Session<DuplexStream>, JoinHandle<Result<()>>)> {
    let (client, server) = duplex(4096);
    let task = tokio::spawn(async move {
        let mut wire = BufReader::new(server);
        for (command, response) in
            std::iter::once(("LOGIN \"fixture\" \"fixture\"", "{tag} OK auth\r\n")).chain(script)
        {
            let mut line = String::new();
            wire.read_line(&mut line).await?;
            let (tag, sent) = line
                .trim_end()
                .split_once(' ')
                .context("fixture expected a tagged command")?;
            assert_eq!(sent, command);
            if response.is_empty() {
                return Ok(());
            }
            wire.write_all(response.replace("{tag}", tag).as_bytes())
                .await?;
        }
        let mut extra = vec![];
        wire.read_to_end(&mut extra).await?;
        assert!(extra.is_empty(), "unexpected extra IMAP commands");
        Ok(())
    });
    let session = Client::new(client)
        .login("fixture", "fixture")
        .await
        .map_err(|(error, _)| error)?;
    Ok((session, task))
}

const SELECT: (&str, &str) = (
    "SELECT \"INBOX\"",
    "* OK [UIDVALIDITY 42] ready\r\n{tag} OK [READ-WRITE] selected\r\n",
);
const FETCH: (&str, &str) = (
    "UID FETCH 10 (UID FLAGS)",
    "* 1 FETCH (UID 10 FLAGS (\\Answered local))\r\n{tag} OK fetched\r\n",
);

#[tokio::test]
async fn flag_write_keeps_server_flags_and_replays_the_durable_result() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let input = action(MailActionKind::Read);
    let (id, plans) = reserve(&db, &input).await;
    let (mut session, task) = peer(vec![
        SELECT,
        FETCH,
        ("UID STORE 10 +FLAGS.SILENT (\\Seen)", "{tag} OK stored\r\n"),
        (
            "UID FETCH 10 (UID FLAGS)",
            "* 1 FETCH (UID 10 FLAGS (local \\Seen \\Answered \\Recent))\r\n{tag} OK fetched\r\n",
        ),
    ])
    .await?;
    assert!(matches!(
        run_item(&db, &id, &plans[0], input.action, false, &mut session).await?,
        ItemOutcome::Done
    ));
    drop(session);
    task.await??;
    journal::finish(&db, &id).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Done);
    assert_eq!(result.changes[0].before.flags, ["\\Answered", "local"]);
    assert_eq!(
        result.changes[0].after.flags,
        ["\\Answered", "\\Seen", "local"]
    );
    let (flags, unread, flagged): (String, bool, bool) =
        sqlx::query_as("SELECT keywords,NOT seen,flagged FROM placements WHERE id=21")
            .fetch_one(&db)
            .await?;
    assert_eq!(serde_json::from_str::<Vec<String>>(&flags)?, ["local"]);
    let flags: Vec<(i64, bool, bool, i64)> = sqlx::query_as(
        "SELECT id,seen,answered,revision FROM placements WHERE message_id=101 ORDER BY id",
    )
    .fetch_all(&db)
    .await?;
    assert_eq!(flags, [(21, true, true, 1), (23, false, false, 0)]);
    assert!(!unread && !flagged);
    assert!(
        matches!(journal::reserve(&db, &input, journal::AccountScope::Source).await, Ok(Reservation::Existing(other)) if other == id)
    );
    let mut conflicting = input.clone();
    conflicting.action = MailActionKind::Unread;
    assert!(matches!(
        journal::reserve(&db, &conflicting, journal::AccountScope::Source).await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    let other_db = &store.mailbox(2).await?.db;
    assert!(journal::result(other_db, &id).await?.is_none());
    assert!(matches!(
        journal::reserve(other_db, &input, journal::AccountScope::Source).await,
        Err(ApiError(StatusCode::NOT_FOUND, _))
    ));
    Ok(())
}

#[tokio::test]
async fn archive_accepts_copyuid_and_repoints_the_same_message() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let input = action(MailActionKind::Archive);
    let (id, plans) = reserve(&db, &input).await;
    let (mut session, task) = peer(vec![
        (
            "CAPABILITY",
            "* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n{tag} OK capabilities\r\n",
        ),
        (
            "STATUS \"Archive\" (UIDVALIDITY)",
            "* STATUS Archive (UIDVALIDITY 47)\r\n{tag} OK status\r\n",
        ),
        SELECT,
        FETCH,
        (
            "UID MOVE 10 \"Archive\"",
            "* OK [COPYUID 47 10 54] moved\r\n* 1 EXPUNGE\r\n{tag} OK moved\r\n",
        ),
    ])
    .await?;
    let supported = protocol::supports_move(&mut session).await?;
    assert!(supported);
    assert!(matches!(
        run_item(&db, &id, &plans[0], input.action, supported, &mut session).await?,
        ItemOutcome::Done
    ));
    drop(session);
    task.await??;
    journal::finish(&db, &id).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Done);
    assert_eq!(
        (result.changes[0].before.uid, result.changes[0].after.uid),
        (10, 54)
    );
    assert_eq!(result.changes[0].after.folder, "Archive");
    let (folder, validity, uid): (i64, u32, u32) =
        sqlx::query_as("SELECT folder_id,uid_validity,uid FROM placements WHERE id=21")
            .fetch_one(&db)
            .await?;
    assert_eq!((folder, validity, uid), (2, 47, 54));
    let attachment: i64 =
        sqlx::query_scalar("SELECT count(*) FROM placements p JOIN attachments USING(message_id) JOIN message_tags USING(message_id) JOIN embeddings USING(message_id) WHERE p.id=21 AND p.message_id=101")
            .fetch_one(&db)
            .await?;
    assert_eq!(attachment, 1);
    let counts: Vec<i64> =
        sqlx::query_scalar("SELECT message_count FROM folders WHERE id IN (1,2) ORDER BY id")
            .fetch_all(&db)
            .await?;
    assert_eq!(counts, [1, 1]);
    Ok(())
}

#[tokio::test]
async fn provider_and_cache_fences_prevent_store_or_move() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let cases = [
        (
            MailActionKind::Read,
            vec![(
                "SELECT \"INBOX\"",
                "* OK [UIDVALIDITY 142] ready\r\n{tag} OK [READ-WRITE] selected\r\n",
            )],
        ),
        (
            MailActionKind::Archive,
            vec![(
                "STATUS \"Archive\" (UIDVALIDITY)",
                "* STATUS Archive (UIDVALIDITY 147)\r\n{tag} OK status\r\n",
            )],
        ),
        (MailActionKind::Flag, vec![SELECT, FETCH]),
    ];
    for (kind, script) in cases {
        let input = action(kind);
        let (id, plans) = reserve(&db, &input).await;
        if kind == MailActionKind::Flag {
            sqlx::query("UPDATE accounts SET generation=generation+1 WHERE id=1")
                .execute(&db)
                .await?;
        }
        let (mut session, task) = peer(script).await?;
        let ItemOutcome::Failed(error) =
            run_item(&db, &id, &plans[0], kind, true, &mut session).await?
        else {
            panic!("expected a fence failure");
        };
        assert!(error.contains("changed"));
        drop(session);
        task.await??;
        journal::fail_item(&db, &id, 21, error).await?;
        journal::finish(&db, &id).await?;
    }
    let mut cross_account = action(MailActionKind::Archive);
    cross_account.mail_account_id = Some(2);
    assert!(matches!(
        journal::reserve(&db, &cross_account, journal::AccountScope::Source).await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    Ok(())
}

#[tokio::test]
async fn unconfirmed_move_is_durable_and_a_new_key_cannot_repeat_it() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let input = action(MailActionKind::Junk);
    let (id, plans) = reserve(&db, &input).await;
    let (mut session, task) = peer(vec![
        (
            "STATUS \"Junk\" (UIDVALIDITY)",
            "* STATUS Junk (UIDVALIDITY 49)\r\n{tag} OK status\r\n",
        ),
        SELECT,
        FETCH,
        ("UID MOVE 10 \"Junk\"", ""),
    ])
    .await?;
    assert!(matches!(
        run_item(&db, &id, &plans[0], input.action, true, &mut session).await?,
        ItemOutcome::Stop(_)
    ));
    drop(session);
    task.await??;
    journal::finish(&db, &id).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Uncertain);
    assert_eq!(
        result.failures[0].status,
        MailActionFailureStatus::Uncertain
    );
    assert!(result.changes.is_empty());
    assert!(
        matches!(journal::reserve(&db, &input, journal::AccountScope::Source).await, Ok(Reservation::Existing(other)) if other == id)
    );
    assert!(matches!(
        journal::reserve(
            &db,
            &action(MailActionKind::Trash),
            journal::AccountScope::Source
        )
        .await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    Ok(())
}

#[tokio::test]
async fn aged_journal_distinguishes_unattempted_items_from_writes() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let mut input = action(MailActionKind::Trash);
    input.message_ids.push(22);
    let (id, plans) = reserve(&db, &input).await;
    assert!(matches!(
        journal::reserve(
            &db,
            &action(MailActionKind::Flag),
            journal::AccountScope::Source
        )
        .await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    let plan = &plans[0];
    assert!(journal::mark_writing(&db, &id, plan, &plan.source.place(vec![])).await?);
    sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
        .bind(&id)
        .execute(&db)
        .await?;
    journal::expire(&db).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Uncertain);
    assert_eq!(
        result.failures[0].status,
        MailActionFailureStatus::Uncertain
    );
    assert_eq!(result.failures[1].status, MailActionFailureStatus::Failed);
    assert!(
        matches!(journal::reserve(&db, &input, journal::AccountScope::Source).await, Ok(Reservation::Existing(other)) if other == id)
    );
    Ok(())
}

/// Interrupts a write on `placement`: reserved, marked writing, then aged out as uncertain.
async fn interrupted(db: &SqlitePool, kind: MailActionKind, placement: i64) -> Result<String> {
    let mut input = action(kind);
    input.message_ids = vec![placement];
    let (id, plans) = reserve(db, &input).await;
    let plan = &plans[0];
    assert!(journal::mark_writing(db, &id, plan, &plan.source.place(vec![])).await?);
    sqlx::query("UPDATE actions SET expires_at=unixepoch()-1 WHERE id=?")
        .bind(&id)
        .execute(db)
        .await?;
    journal::expire(db).await?;
    assert_eq!(
        journal::result(db, &id).await?.unwrap().state,
        MailActionState::Uncertain
    );
    Ok(id)
}

#[tokio::test]
async fn a_completed_sync_settles_interrupted_writes_and_frees_the_message() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    // A move whose source copy is still in place after the sync did not happen.
    let kept = interrupted(&db, MailActionKind::Junk, 21).await?;
    assert!(matches!(
        journal::reserve(
            &db,
            &action(MailActionKind::Trash),
            journal::AccountScope::Source
        )
        .await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    // A move whose source copy left its folder did.
    let gone = interrupted(&db, MailActionKind::Archive, 22).await?;
    // The sync found it gone from the Inbox and its copy in the Archive.
    sqlx::raw_sql(
        "DELETE FROM placements WHERE id=22;
         INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(24,102,2,47,51);",
    )
    .execute(&db)
    .await?;
    // Another account's interrupted writes wait for that account's own sync.
    assert_eq!(settle_uncertain(&db, 2).await?, 0);
    assert_eq!(settle_uncertain(&db, 1).await?, 2);

    let kept = journal::result(&db, &kept).await?.unwrap();
    assert_eq!(kept.state, MailActionState::Failed);
    assert_eq!(kept.failures[0].status, MailActionFailureStatus::Failed);
    let gone = journal::result(&db, &gone).await?.unwrap();
    assert_eq!(gone.state, MailActionState::Done);
    assert_eq!(
        (
            gone.changes[0].after.folder.as_str(),
            gone.changes[0].after.uid
        ),
        ("Archive", 51)
    );
    // The message is free for a new move.
    reserve(&db, &action(MailActionKind::Trash)).await;

    // A flag change settles by the flags the sync found.
    let (_temp, _store, db) = fixture().await?;
    let read = interrupted(&db, MailActionKind::Read, 21).await?;
    sqlx::query("UPDATE placements SET seen=1 WHERE id=21")
        .execute(&db)
        .await?;
    assert_eq!(settle_uncertain(&db, 1).await?, 1);
    assert_eq!(
        journal::result(&db, &read).await?.unwrap().state,
        MailActionState::Done
    );
    Ok(())
}

#[tokio::test]
async fn stale_revision_blocks_a_direct_write_even_when_flags_match_again() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let input = action(MailActionKind::Read);
    let (id, plans) = reserve(&db, &input).await;
    sqlx::raw_sql(
        "UPDATE placements SET flagged=1 WHERE id=21;
        UPDATE placements SET flagged=0 WHERE id=21;",
    )
    .execute(&db)
    .await?;
    let plan = &plans[0];
    assert!(!journal::mark_writing(&db, &id, plan, &plan.source.place(vec![])).await?);
    let item: (i64, i64, i64, String) = sqlx::query_as(
        "SELECT placement_id,message_id,revision,state FROM action_items WHERE action_id=?",
    )
    .bind(&id)
    .fetch_one(&db)
    .await?;
    assert_eq!(item, (21, 101, 0, "pending".to_owned()));
    Ok(())
}

#[tokio::test]
async fn tagged_store_rejection_and_copyuid_mismatch_are_distinct() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let rejected = action(MailActionKind::Flag);
    let (id, plans) = reserve(&db, &rejected).await;
    let (mut session, task) = peer(vec![
        SELECT,
        FETCH,
        (
            "UID STORE 10 +FLAGS.SILENT (\\Flagged)",
            "{tag} NO internal-secret-detail\r\n",
        ),
        FETCH,
    ])
    .await?;
    assert!(matches!(
        run_item(&db, &id, &plans[0], rejected.action, false, &mut session).await?,
        ItemOutcome::Done
    ));
    drop(session);
    task.await??;
    journal::finish(&db, &id).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Failed);
    assert!(!result.error.unwrap().contains("internal-secret-detail"));

    let moved = action(MailActionKind::Trash);
    let (id, plans) = reserve(&db, &moved).await;
    let (mut session, task) = peer(vec![
        (
            "STATUS \"Trash\" (UIDVALIDITY)",
            "* STATUS Trash (UIDVALIDITY 48)\r\n{tag} OK status\r\n",
        ),
        SELECT,
        FETCH,
        (
            "UID MOVE 10 \"Trash\"",
            "{tag} OK [COPYUID 58 10 97] moved\r\n",
        ),
    ])
    .await?;
    assert!(matches!(
        run_item(&db, &id, &plans[0], moved.action, true, &mut session).await?,
        ItemOutcome::Stop(_)
    ));
    drop(session);
    task.await??;
    journal::finish(&db, &id).await?;
    assert_eq!(
        journal::result(&db, &id).await?.unwrap().state,
        MailActionState::Uncertain
    );
    Ok(())
}

#[tokio::test]
async fn concurrent_replay_claims_one_batch_and_reports_partial_outcomes() -> Result<()> {
    let (_temp, _store, db) = fixture().await?;
    let mut input = action(MailActionKind::Unflag);
    input.message_ids.push(22);
    let (a, b) = tokio::join!(
        journal::reserve(&db, &input, journal::AccountScope::Source),
        journal::reserve(&db, &input, journal::AccountScope::Source)
    );
    let (id, plans, replay) = match (a, b) {
        (Ok(Reservation::New { id, plans }), Ok(Reservation::Existing(replay)))
        | (Ok(Reservation::Existing(replay)), Ok(Reservation::New { id, plans })) => {
            (id, plans, replay)
        }
        _ => panic!("exactly one caller must reserve the batch"),
    };
    assert_eq!(id, replay);
    let (mut session, task) = peer(vec![
        SELECT,
        (
            "UID FETCH 10 (UID FLAGS)",
            "* 1 FETCH (UID 10 FLAGS (\\Flagged))\r\n{tag} OK fetched\r\n",
        ),
        (
            "UID STORE 10 -FLAGS.SILENT (\\Flagged)",
            "{tag} OK stored\r\n",
        ),
        (
            "UID FETCH 10 (UID FLAGS)",
            "* 1 FETCH (UID 10 FLAGS ())\r\n{tag} OK fetched\r\n",
        ),
        SELECT,
        ("UID FETCH 11 (UID FLAGS)", "{tag} OK fetched\r\n"),
    ])
    .await?;
    assert!(matches!(
        run_item(&db, &id, &plans[0], input.action, false, &mut session).await?,
        ItemOutcome::Done
    ));
    let ItemOutcome::Failed(error) =
        run_item(&db, &id, &plans[1], input.action, false, &mut session).await?
    else {
        panic!("missing message should fail without a write");
    };
    drop(session);
    task.await??;
    journal::fail_item(&db, &id, 22, error).await?;
    journal::finish(&db, &id).await?;
    let result = journal::result(&db, &id).await?.unwrap();
    assert_eq!(result.state, MailActionState::Partial);
    assert_eq!(result.changes[0].id, 21);
    assert_eq!(result.failures[0].id, 22);
    assert_eq!(
        journal::history(&db, 1).await?[0].state,
        MailActionState::Partial
    );
    Ok(())
}
