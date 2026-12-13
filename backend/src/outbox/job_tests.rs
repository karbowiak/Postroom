use super::*;
use crate::{secrets, sync};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, duplex};

struct TestStore {
    _directory: TempDir,
    server: Server,
    user: i64,
    db: SqlitePool,
}

fn api<T>(result: Result<T, ApiError>) -> Result<T> {
    result.map_err(|error| anyhow::anyhow!("{} {}", error.0, error.1))
}

impl TestStore {
    async fn new() -> Result<Self> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().to_path_buf()).await?;
        let user = store.provision("alice").await?;
        let db = store.mailbox(user).await?.db.clone();
        sqlx::query(
            "INSERT INTO accounts(id,type,label,email,host,port,security,username,secret)
             VALUES(1,'mail','fixture','sender@example.test','127.0.0.1',993,'tls','fixture',X'')",
        )
        .execute(&db)
        .await?;
        sqlx::query(
            "INSERT INTO folders(account_id,path,name,selectable,role)
             VALUES(1,'Sent','Sent',1,'sent')",
        )
        .execute(&db)
        .await?;
        let secret = secrets::seal(store.root(), user, "account-smtp:1", b"fixture password")?;
        sqlx::query(
            "UPDATE accounts SET smtp_host='127.0.0.1',smtp_port=465,smtp_security='tls',smtp_username='fixture',smtp_secret=? WHERE id=1",
        ).bind(secret).execute(&db).await?;
        Ok(Self {
            _directory: directory,
            server: Server {
                queue: sync::queue(store.clone())?,
                store,
            },
            user,
            db,
        })
    }

    async fn queued(&self) -> Result<OutboxJob> {
        let id = Uuid::new_v4().to_string();
        api(drafts::create(&self.db, drafts::Mode::New, Some(id.clone()), None, None).await)?;
        api(drafts::save(
            &self.db,
            &id,
            1,
            Fields {
                to: vec!["recipient@example.test".into()],
                bcc: vec!["bcc@example.test".into()],
                subject: "synthetic draft".into(),
                ..Default::default()
            },
        )
        .await)?;
        api(queue(&self.server, &self.db, self.user, &id, 2).await)?;
        let dispatch: String = sqlx::query_scalar("SELECT dispatch_id FROM drafts WHERE id=?")
            .bind(&id)
            .fetch_one(&self.db)
            .await?;
        Ok(OutboxJob {
            user_id: self.user,
            draft_id: id,
            dispatch_id: dispatch,
        })
    }

    async fn state(&self, job: &OutboxJob) -> Result<String> {
        Ok(sqlx::query_scalar("SELECT state FROM drafts WHERE id=?")
            .bind(&job.draft_id)
            .fetch_one(&self.db)
            .await?)
    }
}

#[tokio::test]
async fn cancellation_fences_stale_jobs_and_tenant_commit_redispatches() -> Result<()> {
    let test = TestStore::new().await?;
    let cancelled = test.queued().await?;
    let job_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM river_job j JOIN job_runs r ON r.job_id=j.id
         WHERE j.kind='mail_outbox' AND r.user_id=?",
    )
    .bind(test.user)
    .fetch_one(&test.server.store.server)
    .await?;
    assert_eq!(job_count, 1);
    api(cancel(&test.db, &cancelled.draft_id, Some(2)).await)?;
    let stale = queue(&test.server, &test.db, test.user, &cancelled.draft_id, 2).await;
    assert!(matches!(stale, Err(error) if error.0 == axum::http::StatusCode::CONFLICT));
    process(&test.server.store, &cancelled).await?;
    assert_eq!(test.state(&cancelled).await?, "draft");

    let pending = test.queued().await?;
    sqlx::query(
        "DELETE FROM river_job WHERE kind='mail_outbox' AND json_extract(args,'$.draft_id')=?",
    )
    .bind(&pending.draft_id)
    .execute(&test.server.store.server)
    .await?;
    sqlx::query("UPDATE drafts SET send_at=1 WHERE id=?")
        .bind(&pending.draft_id)
        .execute(&test.db)
        .await?;
    assert_eq!(
        enqueue_due(&test.server.store, &test.server.queue).await?,
        1
    );
    assert_eq!(
        enqueue_due(&test.server.store, &test.server.queue).await?,
        0
    );

    let job_contents: String = sqlx::query_scalar(
        "SELECT json(args) FROM river_job WHERE kind='mail_outbox' AND json_extract(args,'$.draft_id')=?",
    )
    .bind(&pending.draft_id)
    .fetch_one(&test.server.store.server)
    .await?;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&job_contents)?,
        serde_json::json!({
            "user_id": test.user,
            "draft_id": pending.draft_id,
            "dispatch_id": pending.dispatch_id,
        })
    );
    Ok(())
}

#[tokio::test]
async fn interrupted_sends_are_never_reclaimed() -> Result<()> {
    let test = TestStore::new().await?;
    let job = test.queued().await?;
    sqlx::query(
        "UPDATE drafts SET state='sending',lease_id='dead',lease_until=1,send_at=1 WHERE id=?",
    )
    .bind(&job.draft_id)
    .execute(&test.db)
    .await?;
    enqueue_due(&test.server.store, &test.server.queue).await?;
    assert_eq!(test.state(&job).await?, "uncertain");
    process(&test.server.store, &job).await?;
    assert_eq!(test.state(&job).await?, "uncertain");
    Ok(())
}

#[tokio::test]
async fn sent_filing_searches_after_a_lost_append_ack_without_appending_again() -> Result<()> {
    let test = TestStore::new().await?;
    let job = test.queued().await?;
    sqlx::query(
        "UPDATE drafts SET state='sending',lease_id='send',lease_until=unixepoch('subsec')*1000+120000
         WHERE id=?",
    ).bind(&job.draft_id).execute(&test.db).await?;
    finish_submission(
        &test.db,
        &job,
        "send",
        Submission::Accepted {
            rejected: Vec::new(),
        },
    )
    .await?;
    assert_eq!(test.state(&job).await?, "sent-unfiled");
    sqlx::query(
        "UPDATE drafts SET lease_id='file',lease_until=unixepoch('subsec')*1000+120000 WHERE id=?",
    )
    .bind(&job.draft_id)
    .execute(&test.db)
    .await?;
    let mut pending: Pending = sqlx::query_as("SELECT * FROM drafts WHERE id=?")
        .bind(&job.draft_id)
        .fetch_one(&test.db)
        .await?;

    for (provider_has_copy, lose_ack) in [(false, true), (false, false), (true, false)] {
        let (client, server) = duplex(16_384);
        let message_id = pending.message_id.clone();
        let fixture =
            tokio::spawn(async move {
                let mut wire = BufReader::new(server);
                tagged(
                    &mut wire,
                    "LOGIN \"fixture\" \"password\"",
                    "OK authenticated\r\n",
                )
                .await?;
                tagged(
                &mut wire, "EXAMINE \"Sent\"",
                "* 0 EXISTS\r\n* OK [UIDVALIDITY 7] generation\r\n{tag} OK [READ-ONLY] opened\r\n",
            ).await?;
                let search = format!("UID SEARCH HEADER Message-ID \"{message_id}\"");
                let hits = if provider_has_copy {
                    "* SEARCH 5\r\n"
                } else {
                    "* SEARCH\r\n"
                };
                tagged(
                    &mut wire,
                    &search,
                    &format!("{hits}{{tag}} OK searched\r\n"),
                )
                .await?;
                if lose_ack {
                    let mut line = String::new();
                    wire.read_line(&mut line).await?;
                    let (_, append) = line.split_once(' ').context("fixture APPEND command")?;
                    let size: usize = append
                        .strip_prefix("APPEND \"Sent\" (\\Seen) {")
                        .and_then(|value| value.strip_suffix("}\r\n"))
                        .context("fixture APPEND size")?
                        .parse()?;
                    wire.write_all(b"+ continue\r\n").await?;
                    let mut raw = vec![0_u8; size + 2];
                    wire.read_exact(&mut raw).await?;
                    let raw = String::from_utf8(raw)?;
                    assert!(raw.contains(&format!("Message-ID: {message_id}\r\n")));
                    assert!(raw.contains("Bcc: bcc@example.test\r\n"));
                } else {
                    let mut line = String::new();
                    assert_eq!(wire.read_line(&mut line).await?, 0);
                }
                Ok::<_, anyhow::Error>(())
            });
        let client = async_imap::Client::new(client);
        let mut session = client
            .login("fixture", "password")
            .await
            .map_err(|(error, _)| error)?;
        let result = file_on_session(
            &test.server.store,
            &test.db,
            &job,
            "file",
            &pending,
            &mut session,
        )
        .await;
        assert_eq!(result.is_ok(), provider_has_copy);
        drop(session);
        fixture.await??;
        pending = sqlx::query_as("SELECT * FROM drafts WHERE id=?")
            .bind(&job.draft_id)
            .fetch_one(&test.db)
            .await?;
        assert!(pending.append_unconfirmed);
    }
    Ok(())
}

async fn tagged(
    wire: &mut BufReader<tokio::io::DuplexStream>,
    expected: &str,
    reply: &str,
) -> Result<()> {
    let mut line = String::new();
    wire.read_line(&mut line).await?;
    let (tag, command) = line
        .trim_end()
        .split_once(' ')
        .context("fixture tagged command")?;
    assert_eq!(command, expected);
    let reply = if reply.contains("{tag}") {
        reply.replace("{tag}", tag)
    } else {
        format!("{tag} {reply}")
    };
    wire.write_all(reply.as_bytes()).await?;
    Ok(())
}

#[tokio::test]
async fn account_rotation_fences_delivery_and_preserves_the_editable_draft() -> Result<()> {
    let test = TestStore::new().await?;
    let job = test.queued().await?;
    sqlx::raw_sql(
        "UPDATE accounts SET generation=generation+1 WHERE id=1;
        UPDATE drafts SET send_at=1 WHERE state='queued';",
    )
    .execute(&test.db)
    .await?;
    process(&test.server.store, &job).await?;
    let (state, revision, send_at): (String, i64, Option<i64>) =
        sqlx::query_as("SELECT state,revision,send_at FROM drafts WHERE id=?")
            .bind(&job.draft_id)
            .fetch_one(&test.db)
            .await?;
    assert_eq!((state.as_str(), revision, send_at), ("draft", 3, None));
    Ok(())
}

#[tokio::test]
async fn compose_defaults_and_pending_mirrors_are_scoped_to_mail_accounts() -> Result<()> {
    let test = TestStore::new().await?;
    sqlx::raw_sql("INSERT INTO accounts(id,type,label,email) VALUES(2,'mail','fixture2','other@example.test'),(3,'caldav','calendar',NULL);
       INSERT INTO folders(account_id,path,name,role,uid_validity) VALUES(2,'Drafts','Drafts','drafts',45);").execute(&test.db).await?;
    let patch = |id: i64| {
        serde_json::from_value(
            serde_json::json!({"defaultAccount":id,"signature":"Example","sendDelay":2}),
        )
        .unwrap()
    };
    assert!(matches!(
        compose::update_compose(&test.db, patch(3)).await,
        Err(ApiError(axum::http::StatusCode::NOT_FOUND, _))
    ));
    api(compose::update_compose(&test.db, patch(2)).await)?;
    let id = Uuid::new_v4().to_string();
    api(drafts::create(&test.db, drafts::Mode::New, Some(id.clone()), None, None).await)?;
    api(drafts::save(&test.db, &id, 1, Fields::default()).await)?;
    let work: (String, i64, i64) = sqlx::query_as(
        "SELECT w.state,w.generation,d.account_id FROM drafts d
        JOIN work w ON w.kind='mirror' AND w.target='draft:'||d.id WHERE d.id=?",
    )
    .bind(&id)
    .fetch_one(&test.db)
    .await?;
    assert_eq!(work, ("queued".to_owned(), 2, 2));
    let mut conn = test.db.acquire().await?;
    accounts::delete(&mut conn, 2).await?;
    let settings = api(compose::compose(&mut conn).await)?;
    assert_eq!(settings.default_account, None);
    assert_eq!(settings.send_delay, 2);
    assert_eq!(settings.signature, "Example");
    Ok(())
}
