import { db, hash, transaction } from './db'
import { ensureEmbeddingIndex, embeddingIndex, type EmbeddingSettings } from './embedding-config'
import {
  claimWork,
  enqueueWork,
  failWork,
  finishWork,
  workCounts,
  type WorkInput,
  type WorkItem,
} from './work-items'
export function chunkText(text: string, size = 1400, overlap = 160): string[] {
  if (size <= overlap || overlap < 0) throw new Error('Invalid chunk size')
  const normalized = text.replace(/\r\n/g, '\n').trim()
  const chunks: string[] = []
  for (let start = 0; start < normalized.length; start += size - overlap) {
    chunks.push(normalized.slice(start, start + size))
    if (start + size >= normalized.length) break
  }
  return chunks
}
export async function indexChunks(messageId: number, text: string) {
  const index = await ensureEmbeddingIndex()
  await transaction(async () => {
    await db().prepare('DELETE FROM chunks WHERE message_id=?').run(messageId)
    const chunks = chunkText(text)
    for (let start = 0; start < chunks.length; start += 250) {
      const batch = chunks.slice(start, start + 250)
      await db()
        .prepare(
          'INSERT INTO chunks(message_id,ordinal,text,content_hash) VALUES ' +
            batch.map(() => '(?,?,?,?)').join(','),
        )
        .run(...batch.flatMap((chunk, i) => [messageId, start + i, chunk, hash(chunk)]))
    }
    if (index.settings.enabled) {
      const chunkIds = await db()
        .prepare('SELECT id FROM chunks WHERE message_id=? ORDER BY ordinal')
        .all<{ id: number }>(messageId)
      await enqueueWork(
        'embed',
        chunkIds.map(chunk => embedItem(index.key, chunk.id)),
      )
    }
  })
}
/** One chunk to embed into one index; the key keeps a chunk queued once per index. */
export function embedItem(indexKey: string, chunkId: number): WorkInput {
  return { key: `${indexKey}:${chunkId}`, scope: indexKey, ref: chunkId }
}
export type Job = WorkItem & { chunk_id: number; text: string; content_hash: string; model: string }
export async function claimJobs(limit: number): Promise<Job[]> {
  const index = await ensureEmbeddingIndex()
  // Chunks replaced or deleted since they were queued have nothing left to embed; skip past them.
  for (;;) {
    const items = await claimWork('embed', limit, index.key)
    if (!items.length) return []
    const chunks = await db()
      .prepare(`SELECT id,text,content_hash FROM chunks WHERE id IN (${items.map(() => '?').join(',')})`)
      .all<{ id: number; text: string; content_hash: string }>(...items.map(item => item.ref!))
    const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
    const gone = items.filter(item => !byId.has(item.ref!))
    if (gone.length) await finishWork(gone, 'cancelled', 'The text changed before it was embedded.')
    const live = items.filter(item => byId.has(item.ref!))
    if (live.length) {
      return live.map(item => {
        const chunk = byId.get(item.ref!)!
        return {
          ...item,
          chunk_id: chunk.id,
          model: item.scope,
          text: chunk.text,
          content_hash: chunk.content_hash,
        }
      })
    }
  }
}
export async function completeJobs(jobs: Job[], vectors: number[][]) {
  const index = await ensureEmbeddingIndex()
  if (jobs.some(job => job.model !== index.key)) return 0
  if (
    vectors.length !== jobs.length ||
    vectors.some(
      vector => vector.length !== index.settings.dimensions || vector.some(value => !Number.isFinite(value)),
    )
  ) {
    throw new Error('Invalid embedding vector')
  }
  const payload = JSON.stringify(
    jobs.map((job, i) => ({
      id: job.id,
      token: job.lease_token,
      hash: job.content_hash,
      embedding: JSON.stringify(vectors[i]),
    })),
  )
  return await transaction(async () => {
    const rows = await db()
      .prepare(
        `WITH input AS (
    SELECT * FROM jsonb_to_recordset(?::text::jsonb) AS x(id bigint,token text,hash text,embedding text)
   ),owned AS (
    SELECT w.id,w.ref AS chunk_id,i.embedding FROM input i JOIN work_items w ON w.id=i.id
    JOIN chunks c ON c.account_id=w.account_id AND c.id=w.ref
    WHERE w.kind='embed' AND w.lease_token=i.token AND w.state='running' AND c.content_hash=i.hash
    FOR UPDATE OF w
   ),vectors AS (
    INSERT INTO embeddings(index_key,chunk_id,dimensions,embedding)
    SELECT ?,chunk_id,?,embedding::vector FROM owned
    ON CONFLICT(account_id,index_key,chunk_id) DO UPDATE SET embedding=excluded.embedding
    RETURNING chunk_id
   ),chunks_done AS (
    UPDATE chunks SET embedded_model=? WHERE id IN (SELECT chunk_id FROM vectors) RETURNING id
   ) UPDATE work_items SET state='done',completed_at=?,updated_at=?,lease_until=NULL,lease_token=NULL,error=NULL
   WHERE id IN (SELECT id FROM owned) AND ref IN (SELECT id FROM chunks_done)
   RETURNING id`,
      )
      .all(payload, index.key, index.settings.dimensions, index.key, Date.now(), Date.now())
    return rows.length
  })
}
export async function completeJob(job: Job, vector: number[]) {
  await completeJobs([job], [vector])
}
export async function failJob(job: Job, error: string) {
  await failWork([job], error)
}
export async function queueStatus(settings?: EmbeddingSettings) {
  const { queued, running, retry, failed, done } = await workCounts(
    'embed',
    (await embeddingIndex(settings)).key,
  )
  return { queued, running, retry, failed, done }
}
