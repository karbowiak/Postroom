use std::{
    cmp::Ordering,
    collections::{BinaryHeap, HashMap},
    time::Duration,
};

use crate::{
    db::{
        configuration::{self, Area},
        work::Kind,
    },
    search_ai::{
        EmbeddingSettings,
        queue::{self, Claim, ELIGIBLE},
    },
};
use anyhow::{Context, Result, ensure};
use axum::http::StatusCode;
use futures_util::{StreamExt, TryStreamExt, stream};
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers,
    database::begin_sqlite_write,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, QueryBuilder, Sqlite, SqliteConnection, SqlitePool};

use crate::{api::ApiError, storage::Store};

use super::{
    Snapshot,
    provider::{self, Purpose},
    vectors,
};

const CHUNK_SIZE: usize = 1400;
const STRIDE: usize = CHUNK_SIZE - 160;
pub(crate) const SEARCH_CANDIDATES: usize = 200;
const MAX_ATTEMPTS: i64 = 5;

/// Embedding work counts.
#[derive(Serialize, schemars::JsonSchema, FromRow)]
pub(super) struct EmbeddingQueue {
    /// Messages waiting for their first attempt.
    pub queued: i64,
    /// Messages held by workers.
    pub running: i64,
    /// Messages scheduled for another attempt.
    pub retry: i64,
    /// Messages awaiting a manual retry.
    pub failed: i64,
    /// Searchable chunks stored at the current generation.
    pub done: i64,
}

/// Estimated size of the eligible cached mail that indexing covers.
#[derive(Serialize, schemars::JsonSchema)]
pub(super) struct Corpus {
    /// Estimated number of text chunks.
    pub chunks: i64,
    /// Estimated number of tokens, at about four characters per token.
    pub tokens: i64,
}

/// Recent embedding request speed for the selected model.
#[derive(Serialize, schemars::JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pace {
    /// Successful requests measured, up to the latest 50.
    samples: i64,
    /// Average request duration in milliseconds. Null without samples.
    ms_per_request: Option<f64>,
    /// Average chunks per request. Null without samples.
    items_per_request: Option<f64>,
    /// Messages that are queued, waiting for a retry or running.
    pub queued: i64,
}

macro_rules! source {
    () => {
        "trim(replace('Subject: '||m.subject||char(10)||'From: '||m.from_name||' '||m.from_address||
             char(10)||'To: '||coalesce((SELECT group_concat(address,', ') FROM message_addresses
             WHERE message_id=m.id AND role IN ('to','cc')), '')||char(10)||char(10)||m.text,
             char(13)||char(10),char(10)),char(9)||char(10)||char(13)||' ')"
    };
}

/// Sizes the indexed text from stored byte lengths, so it reads no message text: measuring
/// `source!()` itself read every message body. Labels add 24 bytes. Non-ASCII text and the
/// whitespace `source!()` trims make the estimate a little high.
pub(super) async fn corpus(conn: &mut SqliteConnection) -> Result<Corpus> {
    let sql = concat!(
        "WITH lengths AS (SELECT 24+octet_length(m.subject)+octet_length(m.from_name)
            +octet_length(m.from_address)+octet_length(m.text)
            +coalesce((SELECT sum(octet_length(address)+2) FROM message_addresses
                       WHERE message_id=m.id AND role IN ('to','cc')),0) AS chars
         FROM messages m WHERE ",
        queue::eligible_set!(),
        ") SELECT coalesce(sum(1+(max(0,chars-?1)+?2-1)/?2),0),(coalesce(sum(chars),0)+2)/4 FROM lengths"
    );
    let (chunks, tokens) = sqlx::query_as(sql)
        .bind(CHUNK_SIZE as i64)
        .bind(STRIDE as i64)
        .fetch_one(conn)
        .await?;
    Ok(Corpus { chunks, tokens })
}

pub(super) async fn queue(conn: &mut SqliteConnection) -> Result<EmbeddingQueue> {
    let generation = configuration::generation(conn, EmbeddingSettings::PREFIX).await?;
    let sql = concat!(
      "SELECT count(*) FILTER(WHERE state='queued' AND error IS NULL) AS queued,
      count(*) FILTER(WHERE state='running') AS running,count(*) FILTER(WHERE state='queued' AND error IS NOT NULL) AS retry,
      count(*) FILTER(WHERE state='failed') AS failed,(SELECT count(*) FROM embeddings e
      WHERE e.generation=?1 AND e.message_id IN (SELECT m.id FROM messages m
        WHERE m.embedded_generation=?1 AND ",
        // messages_embedded covers the generation, cache and size checks, so only messages
        // embedded at this generation reach the copy check.
        queue::eligible!(),
        ")) AS done FROM work WHERE kind='embed'");
    Ok(sqlx::query_as(sql).bind(generation).fetch_one(conn).await?)
}

pub(super) async fn pace(conn: &mut SqliteConnection, model: &str) -> Result<Pace> {
    Ok(sqlx::query_as(
        "SELECT count(*) AS samples, avg(duration_ms) AS ms_per_request,
                avg(items) AS items_per_request, 0 AS queued
           FROM (SELECT duration_ms,items FROM ai_requests
                 WHERE purpose='embed' AND ok=1 AND model=? ORDER BY id DESC LIMIT 50)",
    )
    .bind(model)
    .fetch_one(conn)
    .await?)
}

fn split_chunks(text: &str) -> Vec<String> {
    let mut text = text;
    let mut chunks = Vec::new();
    while !text.is_empty() {
        let end = text
            .char_indices()
            .nth(CHUNK_SIZE)
            .map_or(text.len(), |(byte, _)| byte);
        chunks.push(text[..end].to_owned());
        if end == text.len() {
            break;
        }
        let advance = text[..end].char_indices().nth(STRIDE).unwrap().0;
        text = &text[advance..];
    }
    chunks
}

fn normalized(vector: &[f32]) -> Vec<f32> {
    let norm = vector
        .iter()
        .map(|&v| f64::from(v).powi(2))
        .sum::<f64>()
        .sqrt();
    vector
        .iter()
        .map(|&v| (f64::from(v) / norm) as f32)
        .collect()
}

pub(super) fn vector_blob(vector: &[f32]) -> Vec<u8> {
    normalized(vector)
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect()
}

struct Passage {
    claim: Claim,
    id: i64,
    offset: i64,
    chunks: Vec<String>,
    last: bool,
}

/// Take at most one provider batch per pass. Long messages resume at the next chunk.
/// The search query only sees a message after the last chunk commits.
async fn prepare(db: &SqlitePool, snapshot: &Snapshot) -> Result<Vec<Passage>> {
    let limit = usize::from(snapshot.settings.batch_size);
    let claims = queue::claim(db, Kind::Embed, limit as i64).await?;
    if claims.is_empty() {
        return Ok(Vec::new());
    }
    // Read the batch's texts without the write lock: up to a batch of whole messages, which other
    // writers of the mailbox would wait for. The lease keeps the messages' work to this pass, and
    // `finish` checks the settings and each message again before it saves.
    let mut conn = db.acquire().await?;
    let current = snapshot.current(&mut conn).await?;
    let mut remaining = limit;
    let mut passages = Vec::new();
    let (mut later, mut done) = (Vec::new(), Vec::new());
    let sql = concat!(
        "SELECT ",
        source!(),
        " FROM messages m WHERE m.id=? AND m.embedded_generation IS NOT ? AND ",
        queue::eligible!()
    );
    for claim in claims {
        if !current || remaining == 0 {
            later.push(claim);
            continue;
        }
        let id = claim.message().unwrap_or_default();
        let text: Option<String> = sqlx::query_scalar(sql)
            .bind(id)
            .bind(snapshot.revision)
            .fetch_optional(&mut *conn)
            .await?;
        let Some(text) = text else {
            done.push(claim);
            continue;
        };
        let offset: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM embeddings WHERE message_id=? AND generation=?",
        )
        .bind(id)
        .bind(snapshot.revision)
        .fetch_one(&mut *conn)
        .await?;
        let start = text
            .char_indices()
            .nth(offset as usize * STRIDE)
            .map_or(text.len(), |(i, _)| i);
        let end = text[start..]
            .char_indices()
            .nth(CHUNK_SIZE + (remaining - 1) * STRIDE)
            .map_or(text.len(), |(i, _)| start + i);
        let chunks = split_chunks(&text[start..end]);
        remaining -= chunks.len();
        passages.push(Passage {
            claim,
            id,
            offset,
            chunks,
            last: end == text.len(),
        });
    }
    drop(conn);
    if !later.is_empty() || !done.is_empty() {
        let mut tx = begin_sqlite_write(db).await?;
        for claim in later {
            claim.reschedule(&mut tx, snapshot.revision).await?;
        }
        // No longer eligible, or embedded at this generation already.
        for claim in done {
            claim.finish(&mut tx).await?;
        }
        tx.commit().await?;
    }
    Ok(passages)
}

async fn finish(
    db: &SqlitePool,
    snapshot: &Snapshot,
    passages: &[Passage],
    vectors: Result<Vec<Vec<f32>>>,
) -> Result<()> {
    let mut tx = begin_sqlite_write(db).await?;
    let current = snapshot.current(&mut tx).await?;
    let generation = configuration::generation(&mut tx, EmbeddingSettings::PREFIX).await?;
    if let Err(error) = &vectors {
        let failure = crate::logging::Failure::of(error);
        tracing::warn!(passages = passages.len(), %failure, "Embedding request failed");
    }
    let mut vectors = vectors.ok().map(Vec::into_iter);
    let sql = concat!(
        "SELECT EXISTS(SELECT 1 FROM messages m WHERE m.id=? AND ",
        queue::eligible!(),
        ")"
    );
    for passage in passages {
        let Passage {
            claim,
            id,
            chunks,
            offset,
            last,
        } = passage;
        let batch = vectors
            .as_mut()
            .map(|rows| rows.take(chunks.len()).collect::<Vec<_>>());
        if !claim.current(&mut tx).await? {
            continue;
        }
        if !current {
            claim.reschedule(&mut tx, generation).await?;
            continue;
        }
        if !sqlx::query_scalar::<_, bool>(sql)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?
        {
            claim.finish(&mut tx).await?;
            continue;
        }
        let Some(batch) = batch else {
            let at = (claim.item.attempts < MAX_ATTEMPTS)
                .then(|| crate::auth::now() / 1000 + 30 * (1 << (claim.item.attempts - 1)));
            claim
                .retry(&mut tx, "Embedding request failed.", at)
                .await?;
            continue;
        };
        ensure!(batch.len() == chunks.len(), "Incorrect vector count");
        // The vector index covers this generation at this width; a new model remakes it empty.
        if let Some(first) = batch.first() {
            vectors::ensure(&mut tx, generation, first.len()).await?;
        }
        for (i, (text, vector)) in chunks.iter().zip(batch).enumerate() {
            sqlx::query(
                "INSERT INTO embeddings(message_id,chunk,text,vector,generation) VALUES(?,?,?,?,?)
                ON CONFLICT(message_id,chunk) DO UPDATE SET text=excluded.text,vector=excluded.vector,generation=excluded.generation",
            )
            .bind(id)
            .bind(offset + i as i64)
            .bind(text)
            .bind(vector_blob(&vector))
            .bind(generation)
            .execute(&mut *tx)
            .await?;
        }
        if *last {
            sqlx::query("UPDATE messages SET embedded_generation=? WHERE id=?")
                .bind(generation)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            claim.finish(&mut tx).await?;
        } else {
            claim.reschedule(&mut tx, generation).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn process(db: &SqlitePool, snapshot: &Snapshot) -> Result<()> {
    let passages = prepare(db, snapshot).await?;
    if passages.is_empty() {
        return Ok(());
    }
    let texts: Vec<_> = passages
        .iter()
        .flat_map(|p| p.chunks.iter().cloned())
        .collect();
    let vectors = provider::embed(
        db,
        &snapshot.settings,
        snapshot.connection.as_ref(),
        Purpose::Passage,
        &texts,
    )
    .await;
    finish(db, snapshot, &passages, vectors).await
}

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "search_embed")]
struct EmbedJob {
    user_id: i64,
}

struct EmbedWorker {
    store: Store,
}

pub(crate) fn register_workers(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(crate::logging::Logged(EmbedWorker { store }))?;
    Ok(())
}

async fn has_due(db: &SqlitePool) -> Result<bool> {
    Ok(queue::due(&mut *db.acquire().await?, Kind::Embed).await?)
}

pub(crate) async fn enqueue_for_user(store: &Store, queue: &Client, user: i64) -> Result<bool> {
    let Some(mailbox) = store.existing_mailbox(user).await? else {
        return Ok(false);
    };
    if !has_due(&mailbox.db).await? {
        return Ok(false);
    }
    let mut tx = begin_sqlite_write(&store.server).await?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM river_job WHERE kind='search_embed'
         AND state IN ('available','scheduled','running','retryable','pending')
         AND json_extract(args,'$.user_id')=?)",
    )
    .bind(user)
    .fetch_one(&mut *tx)
    .await?;
    if !active {
        let job = queue
            .insert(EmbedJob { user_id: user })
            .opts(InsertOpts::default().with_max_attempts(5))
            .tx(&mut tx)
            .await?;
        sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?)")
            .bind(job.id())
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(!active)
}

pub(crate) async fn enqueue_due(store: &Store, queue: &Client) -> Result<usize> {
    let mut scheduled = 0;
    let mut failure = None;
    for user in crate::imap::active_users(store).await? {
        match enqueue_for_user(store, queue, user).await {
            Ok(inserted) => scheduled += usize::from(inserted),
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(scheduled), Err)
}

impl Worker<EmbedJob> for EmbedWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<EmbedJob>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(165))
    }

    async fn work(&self, ctx: WorkContext, job: Job<EmbedJob>) -> Result<WorkOutcome> {
        let user = job.args.user_id;
        if !crate::imap::active_user(&self.store, user).await? {
            return Ok(WorkOutcome::Complete);
        }
        let mailbox = self.store.mailbox(user).await?;
        let db = &mailbox.db;
        let snapshot = Snapshot::load(&self.store, user, db).await?;
        if !snapshot.settings.enabled {
            // Sync enqueues every new message. Enabling indexing later queues a fresh pass.
            let mut tx = begin_sqlite_write(db).await?;
            if !configuration::read::<EmbeddingSettings>(&mut tx)
                .await?
                .enabled
            {
                let pending = queue::skip_disabled(&mut tx, Kind::Embed).await?;
                tx.commit().await?;
                if !pending {
                    return Ok(WorkOutcome::Complete);
                }
            }
            return Ok(WorkOutcome::Snooze(Duration::from_secs(1)));
        }
        let process = stream::iter(0..snapshot.settings.concurrency)
            .map(|_| process(db, &snapshot))
            .buffer_unordered(usize::from(snapshot.settings.concurrency))
            .try_collect::<Vec<()>>();
        tokio::select! {
            result = process => {result?;},
            _ = ctx.cancellation_token().cancelled() => return Ok(WorkOutcome::Snooze(Duration::from_secs(1))),
        }
        if has_due(db).await? {
            Ok(WorkOutcome::Snooze(Duration::from_secs(1)))
        } else {
            Ok(WorkOutcome::Complete)
        }
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

pub(crate) struct SemanticMatches {
    pub ids: Vec<i64>,
    pub warning: Option<String>,
    pub revision: i64,
}

#[derive(Clone, Copy)]
struct Match {
    id: i64,
    score: f64,
}

impl Eq for Match {}
impl PartialEq for Match {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl PartialOrd for Match {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Match {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.id.cmp(&other.id))
    }
}

fn compare_vector(blob: &[u8], query: &[f32]) -> Result<f64> {
    ensure!(
        blob.len() == query.len() * 4,
        "stored vector has incorrect dimensions"
    );
    Ok(blob
        .as_chunks::<4>()
        .0
        .iter()
        .zip(query)
        .map(|(bytes, value)| f64::from(f32::from_le_bytes(*bytes)) * f64::from(*value))
        .sum())
}

fn keep_best(heap: &mut BinaryHeap<Match>, candidate: Match) {
    if heap.len() < SEARCH_CANDIDATES {
        heap.push(candidate);
    } else if let Some(mut worst) = heap.peek_mut()
        && candidate < *worst
    {
        *worst = candidate;
    }
}

/// The messages nearest `query` among those `eligible` selects (a `WITH eligible AS (...` query
/// left open), best first, each scored by its nearest chunk. With the vector index, its nearest
/// eligible chunks are rescored with their full vectors; without it, every eligible vector is.
async fn rank(
    conn: &mut SqliteConnection,
    mut eligible: QueryBuilder<Sqlite>,
    query: &[f32],
) -> Result<Vec<i64>> {
    let generation = configuration::generation(conn, EmbeddingSettings::PREFIX).await?;
    let query = normalized(query);
    if vectors::ready(conn, generation, query.len()).await? {
        let chunks = vectors::nearest(conn, eligible, generation, &query).await?;
        let mut scores = HashMap::<i64, f64>::new();
        let mut rows = sqlx::query_as::<_, (i64, Vec<u8>)>(
            "SELECT message_id,vector FROM embeddings WHERE rowid IN (SELECT value FROM json_each(?))",
        )
        .bind(serde_json::to_string(&chunks)?)
        .fetch(conn);
        while let Some((id, blob)) = rows.try_next().await? {
            let score = compare_vector(&blob, &query)?;
            scores
                .entry(id)
                .and_modify(|best| *best = best.max(score))
                .or_insert(score);
        }
        let mut best = BinaryHeap::new();
        for (id, score) in scores {
            keep_best(&mut best, Match { id, score });
        }
        return Ok(best_first(best));
    }
    eligible.push(") SELECT c.message_id,c.vector FROM embeddings c JOIN messages m ON m.id=c.message_id WHERE c.generation=")
        .push_bind(generation).push(" AND m.embedded_generation=c.generation AND ").push(ELIGIBLE)
        .push(" AND c.message_id IN (SELECT id FROM eligible) ORDER BY c.message_id");
    let mut rows = eligible.build_query_as::<(i64, Vec<u8>)>().fetch(conn);
    let mut best = BinaryHeap::new();
    let mut pending = None::<Match>;
    while let Some((id, blob)) = rows.try_next().await? {
        let score = compare_vector(&blob, &query)?;
        if let Some(match_) = pending.as_mut().filter(|row| row.id == id) {
            match_.score = match_.score.max(score);
        } else if let Some(previous) = pending.replace(Match { id, score }) {
            keep_best(&mut best, previous);
        }
    }
    if let Some(last) = pending {
        keep_best(&mut best, last);
    }
    Ok(best_first(best))
}

fn best_first(best: BinaryHeap<Match>) -> Vec<i64> {
    best.into_sorted_vec()
        .into_iter()
        .map(|row| row.id)
        .collect()
}

pub(crate) async fn semantic_search(
    store: &Store,
    user: i64,
    query: &str,
    eligible: QueryBuilder<Sqlite>,
) -> Result<SemanticMatches, ApiError> {
    semantic_search_with(store, user, eligible, async |snapshot: &Snapshot, db| {
        provider::embed(
            db,
            &snapshot.settings,
            snapshot.connection.as_ref(),
            Purpose::Query,
            &[query.to_owned()],
        )
        .await?
        .pop()
        .context("AI provider returned no query embedding.")
    })
    .await
}

async fn semantic_search_with(
    store: &Store,
    user: i64,
    eligible: QueryBuilder<Sqlite>,
    embed: impl AsyncFnOnce(&Snapshot, &SqlitePool) -> Result<Vec<f32>>,
) -> Result<SemanticMatches, ApiError> {
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let snapshot = Snapshot::load(store, user, db)
        .await
        .map_err(ApiError::internal)?;
    if !snapshot.settings.enabled {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Embeddings are disabled".into(),
        ));
    }
    let sql = concat!(
        "SELECT EXISTS(SELECT 1 FROM embeddings c JOIN messages m ON m.id=c.message_id WHERE m.embedded_generation=c.generation AND c.generation=? AND ",
        queue::eligible!(),
        ")"
    );
    let exists: bool = sqlx::query_scalar(sql)
        .bind(snapshot.revision)
        .fetch_one(db)
        .await
        .map_err(ApiError::internal)?;
    if !exists {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "No embeddings indexed yet".into(),
        ));
    }
    let vector = embed(&snapshot, db).await;
    let vector = vector.map_err(ApiError::provider)?;
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let changed = || {
        ApiError(
            StatusCode::CONFLICT,
            "The embedding index changed during search. Try again.".into(),
        )
    };
    if !snapshot
        .current(&mut tx)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(changed());
    }
    let ids = tokio::time::timeout(Duration::from_secs(10), rank(&mut tx, eligible, &vector))
        .await
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "Semantic search timed out".into()))?
        .map_err(ApiError::internal)?;
    let queue = queue(&mut tx).await.map_err(ApiError::internal)?;
    let corpus = corpus(&mut tx).await.map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    let mut conn = db.acquire().await.map_err(ApiError::internal)?;
    if !snapshot
        .current(&mut conn)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(changed());
    }
    let warning = (queue.done < corpus.chunks).then(|| {
        format!(
            "Semantic index is incomplete: {} of {} chunks embedded",
            queue.done, corpus.chunks
        )
    });
    Ok(SemanticMatches {
        ids,
        warning,
        revision: snapshot.revision,
    })
}
