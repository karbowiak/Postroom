import { randomUUID } from 'node:crypto'
import { db, hash, transaction } from './db'
import { ensureEmbeddingIndex, embeddingSettings } from './embedding-config'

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

export function indexChunks(messageId: number, text: string) {
  transaction(() => {
    const { table: vectorTable } = ensureEmbeddingIndex()
    const old = db().prepare('SELECT id FROM chunks WHERE message_id=?').all(messageId) as { id: number }[]
    for (const row of old) db().prepare(`DELETE FROM ${vectorTable} WHERE chunk_id=?`).run(row.id)
    db().prepare('DELETE FROM chunks WHERE message_id=?').run(messageId)
    const insert = db().prepare('INSERT INTO chunks(message_id,ordinal,text,content_hash) VALUES(?,?,?,?)')
    chunkText(text).forEach((chunk, ordinal) => {
      const id = Number(insert.run(messageId, ordinal, chunk, hash(chunk)).lastInsertRowid)
      if (embeddingSettings().enabled) enqueue(id)
    })
  })
}

export function enqueue(chunkId: number) {
  const { key: embeddingKey } = ensureEmbeddingIndex()
  const now = Date.now()
  db()
    .prepare(`INSERT OR IGNORE INTO jobs(job_key,chunk_id,model,available_at,created_at) VALUES(?,?,?,?,?)`)
    .run(`${embeddingKey}:${chunkId}`, chunkId, embeddingKey, now, now)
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
export function claimJobs(limit: number): Job[] {
  const { key: embeddingKey } = ensureEmbeddingIndex()
  return transaction(() => {
    db()
      .prepare(
        `UPDATE jobs SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'retry' END,lease_token=NULL,lease_until=NULL WHERE state='running' AND lease_until<?`,
      )
      .run(Date.now())
    const ready = db()
      .prepare(
        `SELECT j.id,j.chunk_id,j.attempts,j.model,c.text,c.content_hash FROM jobs j JOIN chunks c ON c.id=j.chunk_id
      WHERE j.model=? AND j.state IN ('queued','retry') AND j.available_at<=? ORDER BY j.id LIMIT ?`,
      )
      .all(embeddingKey, Date.now(), limit) as Job[]
    for (const job of ready) {
      job.lease_token = randomUUID()
      job.attempts++
      db()
        .prepare(`UPDATE jobs SET state='running',attempts=?,lease_token=?,lease_until=? WHERE id=?`)
        .run(job.attempts, job.lease_token, Date.now() + 300_000, job.id)
    }
    return ready
  })
}

export function completeJob(job: Job, vector: number[]) {
  transaction(() => {
    const { key: embeddingKey, table: vectorTable, settings } = ensureEmbeddingIndex()
    if (job.model !== embeddingKey) return
    if (vector.length !== settings.dimensions || vector.some(value => !Number.isFinite(value))) {
      throw new Error('Invalid embedding vector')
    }
    const owned = db()
      .prepare(
        `SELECT j.id FROM jobs j JOIN chunks c ON c.id=j.chunk_id WHERE j.id=? AND j.lease_token=? AND j.state='running' AND c.content_hash=?`,
      )
      .get(job.id, job.lease_token, job.content_hash)
    if (!owned) return
    db().prepare(`DELETE FROM ${vectorTable} WHERE chunk_id=?`).run(job.chunk_id)
    db()
      .prepare(`INSERT INTO ${vectorTable}(chunk_id,embedding) VALUES(?,?)`)
      .run(BigInt(job.chunk_id), new Float32Array(vector))
    db().prepare('UPDATE chunks SET embedded_model=? WHERE id=?').run(embeddingKey, job.chunk_id)
    db()
      .prepare(
        `UPDATE jobs SET state='done',completed_at=?,lease_until=NULL,lease_token=NULL,error=NULL WHERE id=?`,
      )
      .run(Date.now(), job.id)
  })
}

export function failJob(job: Job, error: string) {
  db()
    .prepare(
      `UPDATE jobs SET state=?,error=?,available_at=?,lease_until=NULL,lease_token=NULL WHERE id=? AND lease_token=?`,
    )
    .run(
      job.attempts >= 5 ? 'failed' : 'retry',
      error,
      Date.now() + Math.min(3600, 15 * 2 ** job.attempts) * 1000,
      job.id,
      job.lease_token,
    )
}

export function queueStatus() {
  const { key: embeddingKey } = ensureEmbeddingIndex()
  const states = db()
    .prepare('SELECT state,COUNT(*) AS count FROM jobs WHERE model=? GROUP BY state')
    .all(embeddingKey) as { state: string; count: number }[]
  const counts: Record<'queued' | 'running' | 'retry' | 'failed' | 'done', number> = {
    queued: 0,
    running: 0,
    retry: 0,
    failed: 0,
    done: 0,
  }
  for (const row of states) if (row.state in counts) counts[row.state as keyof typeof counts] = row.count
  return counts
}
