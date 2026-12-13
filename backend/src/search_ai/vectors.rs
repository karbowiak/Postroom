//! The vector index of semantic search: a sqlite-vec `vec0` table, `embedding_bits`, of one bit per
//! dimension (its sign) for every stored embedding of the current generation, keyed by the
//! embedding's rowid. A search finds the nearest eligible chunks there in milliseconds, then
//! rescores only those with their full vectors (`index::rank`), instead of reading every vector:
//! 4,096 dimensions take 16 KB as floats and 512 bytes as bits.
//!
//! The table's width is the embedding model's, so it is made at run time (`ensure`), with triggers
//! on `embeddings` that keep it in step in the same transactions. A new generation remakes it
//! empty, and the new embeddings fill it as they are stored. Embeddings stored before the index
//! existed are added by the `vector-index` data migration (`backfill`). Bit vectors need whole
//! bytes: an embedding width that is not a multiple of 8 gets no index, and search reads every
//! vector as before.

use anyhow::Result;
use sqlx::{AssertSqlSafe, QueryBuilder, Sqlite, SqliteConnection, SqlitePool};

use super::{EmbeddingSettings, index::vector_blob, queue::ELIGIBLE};
use crate::{
    db::configuration::{self, Area},
    upgrade::Progress,
};

/// How many chunks a search rescores with their full vectors. sqlite-vec allows up to 4,096.
const CANDIDATE_CHUNKS: i64 = 2000;
/// Rows a backfill transaction adds: short write locks between the batches.
const BACKFILL_BATCH: i64 = 500;

/// Makes the index cover `generation` at `dims` dimensions: a fresh, empty table and triggers when
/// it covered another, nothing when it already does. Whether the width can have an index.
pub(super) async fn ensure(
    conn: &mut SqliteConnection,
    generation: i64,
    dims: usize,
) -> Result<bool> {
    if dims == 0 || !dims.is_multiple_of(8) {
        return Ok(false);
    }
    let dims = i64::try_from(dims)?;
    let current: Option<(i64, i64)> =
        sqlx::query_as("SELECT generation, dims FROM embedding_index WHERE id = 1")
            .fetch_optional(&mut *conn)
            .await?;
    if current == Some((generation, dims)) {
        return Ok(true);
    }
    // Integers only: the width and generation are the table's shape and the triggers' filter.
    // sqlite-vec knows a bit vector by the subtype `vec_quantize_binary` gives its value, which
    // `INSERT ... SELECT` into a virtual table drops: every insert here is `INSERT ... VALUES`.
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER IF EXISTS embedding_bits_insert;
         DROP TRIGGER IF EXISTS embedding_bits_update;
         DROP TRIGGER IF EXISTS embedding_bits_retire;
         DROP TRIGGER IF EXISTS embedding_bits_delete;
         DROP TABLE IF EXISTS embedding_bits;
         CREATE VIRTUAL TABLE embedding_bits USING vec0(bits bit[{dims}]);
         CREATE TRIGGER embedding_bits_insert AFTER INSERT ON embeddings
             WHEN new.generation = {generation} BEGIN
             INSERT INTO embedding_bits(rowid, bits) VALUES (new.rowid, vec_quantize_binary(new.vector));
         END;
         CREATE TRIGGER embedding_bits_update AFTER UPDATE OF vector, generation ON embeddings
             WHEN new.generation = {generation} BEGIN
             DELETE FROM embedding_bits WHERE rowid = old.rowid;
             INSERT INTO embedding_bits(rowid, bits) VALUES (new.rowid, vec_quantize_binary(new.vector));
         END;
         CREATE TRIGGER embedding_bits_retire AFTER UPDATE OF generation ON embeddings
             WHEN new.generation != {generation} BEGIN
             DELETE FROM embedding_bits WHERE rowid = old.rowid;
         END;
         CREATE TRIGGER embedding_bits_delete AFTER DELETE ON embeddings BEGIN
             DELETE FROM embedding_bits WHERE rowid = old.rowid;
         END;
         INSERT INTO embedding_index(id, generation, dims) VALUES (1, {generation}, {dims})
             ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, dims = excluded.dims;"
    )))
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

/// Whether a search at `generation` with a `dims`-wide query can use the index: it covers that
/// generation and width, and the embeddings stored before it are in it.
pub(super) async fn ready(
    conn: &mut SqliteConnection,
    generation: i64,
    dims: usize,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM embedding_index WHERE id = 1 AND generation = ? AND dims = ?)
            AND EXISTS(SELECT 1 FROM data_migrations WHERE name = 'vector-index')",
    )
    .bind(generation)
    .bind(i64::try_from(dims)?)
    .fetch_one(conn)
    .await?)
}

/// The rowids of the embeddings nearest `query` by their bits, among the fully embedded chunks of
/// the messages `eligible` selects (a `WITH eligible AS (...` query left open).
pub(super) async fn nearest(
    conn: &mut SqliteConnection,
    mut eligible: QueryBuilder<Sqlite>,
    generation: i64,
    query: &[f32],
) -> Result<Vec<i64>> {
    eligible
        .push(") SELECT rowid FROM embedding_bits WHERE bits MATCH vec_quantize_binary(")
        .push_bind(vector_blob(query))
        .push(") AND k = ")
        .push_bind(CANDIDATE_CHUNKS)
        .push(
            " AND rowid IN (SELECT c.rowid FROM embeddings c JOIN messages m ON m.id=c.message_id
              WHERE m.embedded_generation=",
        )
        .push_bind(generation)
        .push(" AND ")
        .push(ELIGIBLE)
        .push(" AND c.message_id IN (SELECT id FROM eligible)) ORDER BY distance");
    Ok(eligible.build_query_scalar().fetch_all(conn).await?)
}

/// The `vector-index` data migration: makes the index for the current generation and adds the
/// embeddings stored before it, in short transactions. Repeating it adds what is still missing.
pub(crate) async fn backfill(db: &SqlitePool, progress: &mut Progress) -> Result<()> {
    let mut conn = db.acquire().await?;
    let generation = configuration::generation(&mut conn, EmbeddingSettings::PREFIX).await?;
    let dims: Option<i64> = sqlx::query_scalar(
        "SELECT length(vector) / 4 FROM embeddings WHERE generation = ? LIMIT 1",
    )
    .bind(generation)
    .fetch_optional(&mut *conn)
    .await?;
    drop(conn);
    // No embeddings yet: the first one stored makes the index (`ensure` in the embedding worker).
    let Some(dims) = dims else { return Ok(()) };
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let indexed = ensure(&mut tx, generation, usize::try_from(dims)?).await?;
    tx.commit().await?;
    if !indexed {
        return Ok(());
    }
    // Every stored chunk, counted from the primary key: a count by generation reads every vector.
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM embeddings")
        .fetch_one(db)
        .await?;
    progress.total(u64::try_from(total)?);
    let mut after = 0_i64;
    loop {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let rows: Vec<(i64, bool)> = sqlx::query_as(
            "SELECT e.rowid, e.generation = ?
                 AND NOT EXISTS (SELECT 1 FROM embedding_bits b WHERE b.rowid = e.rowid)
             FROM embeddings e WHERE e.rowid > ? ORDER BY e.rowid LIMIT ?",
        )
        .bind(generation)
        .bind(after)
        .bind(BACKFILL_BATCH)
        .fetch_all(&mut *tx)
        .await?;
        let Some(&(last, _)) = rows.last() else { break };
        for &(rowid, _) in rows.iter().filter(|(_, missing)| *missing) {
            sqlx::query(
                "INSERT INTO embedding_bits(rowid, bits)
                 VALUES (?, vec_quantize_binary((SELECT vector FROM embeddings WHERE rowid = ?)))",
            )
            .bind(rowid)
            .bind(rowid)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        after = last;
        progress.advance(u64::try_from(rows.len())?);
    }
    Ok(())
}
