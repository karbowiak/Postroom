use std::time::Duration;

use anyhow::{Context, Result, ensure};
use async_imap::{
    Session,
    imap_proto::{AttributeValue, Response},
};
use riverqueue::{Client, Job, JobArgs, WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{
    imap::{
        self,
        transport::{Wire, command, verify_selection},
    },
    storage::Store,
};

#[path = "mirror.rs"]
pub(super) mod mirror;
#[path = "reply.rs"]
pub(super) mod reply;

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "mail_outbox_followup")]
struct FollowupJob {
    user_id: i64,
}

struct FollowupWorker {
    store: Store,
}

pub(super) fn register_worker(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(crate::logging::Logged(FollowupWorker { store }))?;
    Ok(())
}

pub(super) async fn enqueue(
    store: &Store,
    river: &Client,
    user_id: i64,
    db: &SqlitePool,
) -> Result<bool> {
    if !mirror::due(db).await? && !reply::due(db).await? {
        return Ok(false);
    }
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let queued: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM river_job WHERE kind='mail_outbox_followup'
          AND state IN ('available','scheduled','running','retryable','pending')
          AND json_extract(args,'$.user_id')=?)",
    )
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    if !queued {
        let job = river.insert(FollowupJob { user_id }).tx(&mut tx).await?;
        sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?)")
            .bind(job.id())
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(!queued)
}

impl Worker<FollowupJob> for FollowupWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<FollowupJob>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(240))
    }

    async fn work(&self, ctx: WorkContext, job: Job<FollowupJob>) -> Result<WorkOutcome> {
        let cancel = ctx.cancellation_token();
        let user = job.args.user_id;
        tokio::select! {
            _ = cancel.cancelled() => Ok(WorkOutcome::Snooze(Duration::from_secs(2))),
            result = process(&self.store, user) => {
                result.map_err(|_| anyhow::anyhow!("Mail provider follow-up could not finish"))?;
                Ok(WorkOutcome::Complete)
            }
        }
    }
}

async fn process(store: &Store, user: i64) -> Result<()> {
    if !imap::active_user(store, user).await? {
        return Ok(());
    }
    let mailbox = store.mailbox(user).await?;
    let db = &mailbox.db;
    for _ in 0..3 {
        tokio::time::timeout(Duration::from_secs(30), reply::run(store, db, user))
            .await
            .unwrap_or(Ok(()))?;
        tokio::time::timeout(Duration::from_secs(35), mirror::run(store, db, user))
            .await
            .unwrap_or(Ok(()))?;
    }
    Ok(())
}

pub(super) async fn write(
    session: &mut Session<impl Wire>,
    request: &str,
    validity: u32,
) -> Result<()> {
    command(session, request, |response| {
        verify_selection(response, validity)
    })
    .await
}

pub(super) struct RemoteMessage {
    pub flags: Vec<String>,
    pub header: Option<Vec<u8>>,
}

pub(super) async fn fetch(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
    copy_header: bool,
) -> Result<Option<RemoteMessage>> {
    let header = if copy_header {
        " BODY.PEEK[HEADER.FIELDS (X-Postroom-Draft-Copy)]<0.1024>"
    } else {
        ""
    };
    let mut observed = None;
    command(
        session,
        &format!("UID FETCH {uid} (UID FLAGS{header})"),
        |response| {
            verify_selection(response, validity)?;
            let Response::Fetch(_, attrs) = response else {
                return Ok(());
            };
            if !attrs
                .iter()
                .any(|attr| matches!(attr, AttributeValue::Uid(value) if *value == uid))
            {
                return Ok(());
            }
            let flags = attrs
                .iter()
                .find_map(|attr| match attr {
                    AttributeValue::Flags(values) => {
                        Some(values.iter().map(|value| value.to_string()).collect())
                    }
                    _ => None,
                })
                .context("IMAP FETCH omitted flags")?;
            let header = attrs.iter().find_map(|attr| match attr {
                AttributeValue::BodySection {
                    section: Some(_),
                    index,
                    data: Some(data),
                } if index.is_none_or(|index| index == 0) => Some(data.to_vec()),
                _ => None,
            });
            ensure!(
                observed.is_none(),
                "IMAP FETCH returned the requested UID twice"
            );
            observed = Some(RemoteMessage { flags, header });
            Ok(())
        },
    )
    .await?;
    Ok(observed)
}

impl RemoteMessage {
    pub(super) fn has(&self, flag: &str) -> bool {
        self.flags
            .iter()
            .any(|value| value.eq_ignore_ascii_case(flag))
    }
}
