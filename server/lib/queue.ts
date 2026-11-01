import { randomUUID } from 'node:crypto'
import { db, hash, transaction } from './db'
import { ensureEmbeddingIndex, embeddingIndex, type EmbeddingSettings } from './embedding-config'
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
      await db()
        .prepare(
          `INSERT INTO jobs(job_key,chunk_id,model,available_at,created_at)
   SELECT ? || ':' || id,id,?,?,? FROM chunks WHERE message_id=?
   ON CONFLICT(account_id,job_key) DO NOTHING`,
        )
        .run(index.key, index.key, Date.now(), Date.now(), messageId)
    }
  })
}
export interface Job {
  id: number
  chunk_id: number
  attempts: number
  lease_token: string
  text: string
  content_hash: string
  model: string
}
export async function claimJobs(limit: number): Promise<Job[]> {
  const index = await ensureEmbeddingIndex()
  return await transaction(async () => {
    await db()
      .prepare(
        `UPDATE jobs SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'retry' END,lease_token=NULL,lease_until=NULL
    WHERE state='running' AND lease_until<?`,
      )
      .run(Date.now())
    const jobs = (await db()
      .prepare(
        `SELECT j.id,j.chunk_id,j.attempts,j.model,c.text,c.content_hash
    FROM jobs j JOIN chunks c ON c.account_id=j.account_id AND c.id=j.chunk_id
    WHERE j.model=? AND j.state IN ('queued','retry') AND j.available_at<=?
    ORDER BY j.available_at,j.id LIMIT ? FOR UPDATE OF j SKIP LOCKED`,
      )
      .all<Job>(index.key, Date.now(), limit)) as Job[]
    if (!jobs.length) return jobs
    const token = randomUUID()
    await db()
      .prepare(
        `UPDATE jobs SET state='running',attempts=attempts+1,lease_token=?,lease_until=?
    WHERE id IN (${jobs.map(() => '?').join(',')})`,
      )
      .run(token, Date.now() + 300000, ...jobs.map(job => job.id))
    for (const job of jobs) {
      job.lease_token = token
      job.attempts++
    }
    return jobs
  })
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
    SELECT j.id,j.chunk_id,i.embedding FROM input i JOIN jobs j ON j.id=i.id
    JOIN chunks c ON c.account_id=j.account_id AND c.id=j.chunk_id
    WHERE j.lease_token=i.token AND j.state='running' AND c.content_hash=i.hash
    FOR UPDATE OF j
   ),vectors AS (
    INSERT INTO embeddings(index_key,chunk_id,dimensions,embedding)
    SELECT ?,chunk_id,?,embedding::vector FROM owned
    ON CONFLICT(account_id,index_key,chunk_id) DO UPDATE SET embedding=excluded.embedding
    RETURNING chunk_id
   ),chunks_done AS (
    UPDATE chunks SET embedded_model=? WHERE id IN (SELECT chunk_id FROM vectors) RETURNING id
   ) UPDATE jobs SET state='done',completed_at=?,lease_until=NULL,lease_token=NULL,error=NULL
   WHERE id IN (SELECT id FROM owned) AND chunk_id IN (SELECT id FROM chunks_done)
   RETURNING id`,
      )
      .all(payload, index.key, index.settings.dimensions, index.key, Date.now())
    return rows.length
  })
}
export async function completeJob(job: Job, vector: number[]) {
  await completeJobs([job], [vector])
}
export async function failJob(job: Job, error: string) {
  await db()
    .prepare(
      `UPDATE jobs SET state=?,error=?,available_at=?,lease_until=NULL,lease_token=NULL
  WHERE id=? AND lease_token=?`,
    )
    .run(
      job.attempts >= 5 ? 'failed' : 'retry',
      error,
      Date.now() + Math.min(3600, 15 * 2 ** job.attempts) * 1000,
      job.id,
      job.lease_token,
    )
}
export async function queueStatus(settings?: EmbeddingSettings) {
  const index = await embeddingIndex(settings)
  const rows = (await db()
    .prepare('SELECT state,COUNT(*) AS count FROM jobs WHERE model=? GROUP BY state')
    .all(index.key)) as {
    state: string
    count: number
  }[]
  const counts: Record<'queued' | 'running' | 'retry' | 'failed' | 'done', number> = {
    queued: 0,
    running: 0,
    retry: 0,
    failed: 0,
    done: 0,
  }
  for (const row of rows) if (row.state in counts) counts[row.state as keyof typeof counts] = row.count
  return counts
}
