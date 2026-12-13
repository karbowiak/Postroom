use std::{collections::HashMap, time::Duration};

use anyhow::{Result, ensure};
use futures_util::{StreamExt, TryStreamExt, stream};
use riverqueue::{
    Client, InsertOpts, InsertResult, Job, JobArgs, JobState, UniqueOpts, WorkCancelled,
    WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers,
};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqlitePool, Transaction};
use url::Url;

use super::{
    Kind, content, open_credentials,
    transport::{self, Collection, Dav},
};
use crate::{db::accounts, imap, storage::Store};

const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;
// Preserve a one-off refresh across queue failures even for manual-only services.
pub(super) const EDIT_REFRESH_DUE: i64 = -1;

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "sync_dav")]
pub(super) struct SyncDav {
    user_id: i64,
    service_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edit_generation: Option<i64>,
}

struct DavWorker(Store);

impl Worker<SyncDav> for DavWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<SyncDav>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(90))
    }

    async fn work(&self, ctx: WorkContext, job: Job<SyncDav>) -> Result<WorkOutcome> {
        tokio::select! {
            biased;
            () = ctx.cancellation_token().cancelled() => Err(anyhow::Error::new(WorkCancelled)),
            result = run(&self.0, job.args) => result.map(|()| WorkOutcome::Complete),
        }
    }
}

pub fn register_workers(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add::<SyncDav, _>(crate::logging::Logged(DavWorker(store)))?;
    Ok(())
}

pub(super) async fn enqueue(
    store: &Store,
    queue: &Client,
    user_id: i64,
    service_id: i64,
) -> Result<InsertResult<SyncDav>> {
    enqueue_job(
        store,
        queue,
        SyncDav {
            user_id,
            service_id,
            edit_generation: None,
        },
    )
    .await
}

pub(crate) async fn enqueue_after_edit(
    store: &Store,
    queue: &Client,
    user_id: i64,
    service_id: i64,
    generation: i64,
) -> Result<()> {
    // Keep an explicit refresh due if River cannot accept it, including for manual accounts.
    let mailbox = store.mailbox(user_id).await?;
    sqlx::query("UPDATE accounts SET next_sync_at=? WHERE id=? AND generation=? AND type IN ('caldav','carddav')")
        .bind(EDIT_REFRESH_DUE)
        .bind(service_id)
        .bind(generation)
        .execute(&mailbox.db)
        .await?;
    let job = enqueue(store, queue, user_id, service_id).await?;
    if job.job.row.state != JobState::Running {
        return Ok(());
    }

    // A running job may have loaded the pre-edit setup. A different queue key
    // lets the new setup refresh while the fenced job drains.
    enqueue_job(
        store,
        queue,
        SyncDav {
            user_id,
            service_id,
            edit_generation: Some(generation),
        },
    )
    .await?;
    Ok(())
}

async fn enqueue_job(
    store: &Store,
    queue: &Client,
    args: SyncDav,
) -> Result<InsertResult<SyncDav>> {
    let states = [
        JobState::Available,
        JobState::Pending,
        JobState::Retryable,
        JobState::Running,
        JobState::Scheduled,
    ];
    let opts = InsertOpts::default()
        .with_max_attempts(3)
        .with_unique(UniqueOpts::new().with_by_args(true).with_by_state(states));
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let user_id = args.user_id;
    let account_id = args.service_id;
    let inserted = queue.insert(args).opts(opts).tx(&mut tx).await?;
    sqlx::query(
        "INSERT INTO job_runs(job_id,user_id,account_id) VALUES (?,?,?) ON CONFLICT(job_id) DO NOTHING",
    )
    .bind(inserted.id())
    .bind(user_id)
    .bind(account_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(inserted)
}

pub async fn enqueue_due(store: &Store, queue: &Client) -> Result<usize> {
    let users = imap::active_users(store).await?;
    let mut inserted = 0;
    let mut failure = None;
    for user in users {
        let due = async {
            let mailbox = store.mailbox(user).await?;
            let mut conn = mailbox.db.acquire().await?;
            let default = super::preferences::interval_seconds(&mut conn).await?;
            sqlx::query_scalar::<_, i64>(
                "SELECT id FROM accounts WHERE type IN ('caldav','carddav') AND next_sync_at <= unixepoch()
                 AND (COALESCE(sync_interval_seconds,?)>0 OR last_attempt_at IS NULL OR next_sync_at=?) ORDER BY id",
            )
            .bind(default)
            .bind(EDIT_REFRESH_DUE)
            .fetch_all(&mut *conn)
            .await
            .map_err(anyhow::Error::from)
        }
        .await;
        match due {
            Ok(services) => {
                for service in services {
                    match enqueue(store, queue, user, service).await {
                        Ok(job) => inserted += usize::from(!job.unique_skipped_as_duplicate),
                        Err(error) => {
                            failure.get_or_insert(error);
                        }
                    }
                }
            }
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(inserted), Err)
}

pub async fn enqueue_configured(store: &Store, queue: &Client, user: i64) -> Result<Vec<i64>> {
    enqueue_services(store, queue, user, None).await
}

/// Queue a refresh for each of the user's DAV services, optionally only those of one kind.
pub(super) async fn enqueue_services(
    store: &Store,
    queue: &Client,
    user: i64,
    kind: Option<Kind>,
) -> Result<Vec<i64>> {
    let mailbox = store.mailbox(user).await?;
    let services: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM accounts WHERE type IN ('caldav','carddav') AND (?1 IS NULL OR type=?1) ORDER BY id")
            .bind(kind.map(Kind::as_str))
            .fetch_all(&mailbox.db)
            .await?;
    let mut jobs = Vec::with_capacity(services.len());
    for service in services {
        jobs.push(enqueue(store, queue, user, service).await?.id());
    }
    Ok(jobs)
}

async fn run(store: &Store, args: SyncDav) -> Result<()> {
    if !imap::active_user(store, args.user_id).await? {
        return Ok(());
    }
    let mailbox = store.mailbox(args.user_id).await?;
    let mut tx = mailbox.db.begin_with("BEGIN IMMEDIATE").await?;
    let default = super::preferences::interval_seconds(&mut tx).await?;
    let claimed = sqlx::query("UPDATE accounts SET generation=generation+1, last_attempt_at=unixepoch(),
         next_sync_at=unixepoch()+COALESCE(sync_interval_seconds,?) WHERE id=? AND type IN ('caldav','carddav')")
         .bind(default).bind(args.service_id).execute(&mut *tx).await?;
    if claimed.rows_affected() == 0 {
        return Ok(());
    }
    let service = accounts::get(&mut tx, args.service_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("missing claimed DAV account"))?;
    tx.commit().await?;

    let generation = service.generation;
    let result = sync_service(&mailbox.db, store, &args, service).await;
    let message = result.as_ref().err().map(|error| error.to_string());
    let mut tx = mailbox.db.begin_with("BEGIN IMMEDIATE").await?;
    let default = super::preferences::interval_seconds(&mut tx).await?;
    let saved = sqlx::query(
        "UPDATE accounts
         SET last_error=?, last_synced_at=CASE WHEN ? IS NULL THEN unixepoch() ELSE last_synced_at END,
             next_sync_at=unixepoch()+COALESCE(sync_interval_seconds,?)
         WHERE id=? AND generation=?",
    )
    .bind(&message).bind(&message).bind(default).bind(args.service_id).bind(generation)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    if saved.rows_affected() == 0 {
        return Ok(());
    }
    result
}

async fn sync_service(
    db: &SqlitePool,
    store: &Store,
    args: &SyncDav,
    service: accounts::Account,
) -> Result<()> {
    let kind = Kind::try_from(service.kind)?;
    let credentials = open_credentials(store, args.user_id, &service)?;
    let dav = Dav::new(
        transport::service_url(
            service
                .url
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("missing DAV endpoint"))?,
        )?,
        kind,
        credentials,
    );
    let collections = dav.discover().await?;
    let mut discovered = Vec::new();
    {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        current(&mut tx, args.service_id, service.generation).await?;
        for collection in collections {
            let id = store_collection(
                &mut tx,
                args.service_id,
                service.generation,
                kind,
                &collection,
            )
            .await?;
            discovered.push((id, collection));
        }
        sqlx::query("DELETE FROM collections WHERE account_id=? AND generation<>?")
            .bind(args.service_id)
            .bind(service.generation)
            .execute(&mut *tx)
            .await?;
        accounts::clear_dangling_defaults(&mut tx).await?;
        tx.commit().await?;
    }

    let mut failed = 0;
    for (id, url) in discovered {
        if let Err(error) = sync_collection(
            db,
            &dav,
            kind,
            args.service_id,
            service.generation,
            id,
            &url,
        )
        .await
        {
            sqlx::query(
                "UPDATE collections SET last_error=? WHERE id=? AND generation=?
                 AND EXISTS(SELECT 1 FROM accounts s
                            WHERE s.id=collections.account_id AND s.generation=collections.generation)",
            )
                .bind(error.to_string())
                .bind(id)
                .bind(service.generation)
                .execute(db)
                .await?;
            failed += 1;
        }
    }
    ensure!(failed == 0, "DAV sync failed for {failed} collection(s)");
    Ok(())
}

async fn current(tx: &mut Transaction<'_, Sqlite>, service_id: i64, generation: i64) -> Result<()> {
    let current: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND generation=?)")
            .bind(service_id)
            .bind(generation)
            .fetch_one(&mut **tx)
            .await?;
    ensure!(current, "DAV service changed during sync");
    Ok(())
}

async fn store_collection(
    tx: &mut Transaction<'_, Sqlite>,
    service_id: i64,
    generation: i64,
    kind: Kind,
    collection: &Collection,
) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "INSERT INTO collections(account_id,kind,url,name,color,writable,generation) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(account_id,url) DO UPDATE SET
         name=excluded.name, color=excluded.color, writable=excluded.writable, generation=excluded.generation
         RETURNING id",
    )
    .bind(service_id).bind(kind.collection_kind()).bind(collection.url.as_str()).bind(&collection.name).bind(&collection.color)
    .bind(collection.writable).bind(generation).fetch_one(&mut **tx).await?)
}

struct Download {
    url: Url,
    etag: Option<String>,
    raw: String,
    fields: content::Summary,
    search_text: String,
}

async fn sync_collection(
    db: &SqlitePool,
    dav: &Dav,
    kind: Kind,
    service_id: i64,
    generation: i64,
    collection_id: i64,
    collection: &Collection,
) -> Result<()> {
    let inventory = dav.inventory(&collection.url).await?;
    let cached: HashMap<String, (i64, Option<String>)> =
        sqlx::query_as::<_, (String, i64, Option<String>)>(
            "SELECT url,id,etag FROM items WHERE collection_id=?",
        )
        .bind(collection_id)
        .fetch_all(db)
        .await?
        .into_iter()
        .map(|(url, id, etag)| (url, (id, etag)))
        .collect();
    let mut unchanged = Vec::new();
    let pending = inventory
        .into_iter()
        .filter(|object| {
            if let Some((id, etag)) = cached.get(object.url.as_str())
                && object
                    .etag
                    .as_ref()
                    .is_some_and(|tag| Some(tag) == etag.as_ref())
            {
                unchanged.push(*id);
                false
            } else {
                true
            }
        })
        .collect::<Vec<_>>();
    let mut downloads = stream::iter(pending)
        .map(|object| async move {
            let (etag, raw) = dav.fetch(&object).await?;
            let (fields, search_text) = content::project(kind, &raw)?;
            Ok::<_, anyhow::Error>(Download {
                url: object.url,
                etag,
                raw,
                fields,
                search_text,
            })
        })
        .buffer_unordered(8);

    // Stage a bounded snapshot before opening the write transaction. Any failed
    // request, malformed item, or size limit leaves the previous cache intact.
    let mut bytes = 0;
    let mut updates = Vec::new();
    while let Some(download) = downloads.try_next().await? {
        bytes += download.raw.len();
        ensure!(
            bytes <= MAX_SNAPSHOT_BYTES,
            "DAV snapshot exceeds its size limit"
        );
        updates.push(download);
    }

    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    current(&mut tx, service_id, generation).await?;
    // One statement for every unchanged item, not one for each, while the write lock is held.
    sqlx::query("UPDATE items SET generation=? WHERE id IN (SELECT value FROM json_each(?))")
        .bind(generation)
        .bind(sqlx::types::Json(&unchanged))
        .execute(&mut *tx)
        .await?;
    for object in updates {
        sqlx::query(
            "INSERT INTO items(collection_id,url,etag,raw,summary,search_text,generation) VALUES (?,?,?,?,?,?,?)
             ON CONFLICT(collection_id,url) DO UPDATE SET etag=excluded.etag, raw=excluded.raw,
             summary=excluded.summary, search_text=excluded.search_text, generation=excluded.generation",
        )
        .bind(collection_id).bind(object.url.as_str()).bind(object.etag).bind(object.raw)
        .bind(object.fields.cached_json()?).bind(object.search_text).bind(generation)
        .execute(&mut *tx).await?;
    }
    sqlx::query("DELETE FROM items WHERE collection_id=? AND generation<>?")
        .bind(collection_id)
        .bind(generation)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE collections SET last_synced_at=unixepoch(),last_error=NULL,sync_token=? WHERE id=?",
    )
    .bind(&collection.sync_token)
    .bind(collection_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
