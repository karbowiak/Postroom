import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { db, hash } from '../server/lib/db'
import { databasePath } from '../server/lib/config'
import {
  embeddingSettings,
  saveEmbeddingSettings,
  ensureEmbeddingIndex,
  embeddingIndex,
} from '../server/lib/embedding-config'
import { embed, processEmbeddings } from '../server/lib/embeddings'
import { claimJobs, completeJob, indexChunks } from '../server/lib/queue'
import { changeTags, listTags } from '../server/lib/tags'

beforeEach(() => {
  db().exec('DELETE FROM mailboxes; DELETE FROM mail_annotations; DELETE FROM classification_jobs;')
  saveEmbeddingSettings({ ...embeddingSettings(), enabled: true, dimensions: 32 }, true)
})
afterEach(() => vi.unstubAllGlobals())
afterAll(() => {
  db().close()
  rmSync(dirname(databasePath), { recursive: true, force: true })
})
function message() {
  const box = Number(
    db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','INBOX')").run().lastInsertRowid,
  )
  const id = Number(
    db()
      .prepare('INSERT INTO messages(mailbox_id,uid,date,text,content_hash,indexed_at) VALUES(?,?,?,?,?,?)')
      .run(box, 1, new Date().toISOString(), 'kept mail', hash('kept mail'), new Date().toISOString())
      .lastInsertRowid,
  )
  indexChunks(id, 'kept mail')
  return id
}
describe('Ollama embeddings', () => {
  it('sends retrieval instructions, requests exact dimensions, rejects truncation and normalizes vectors', async () => {
    const calls: any[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: any) => {
        calls.push({ url, body: JSON.parse(options.body) })
        return new Response(
          JSON.stringify(
            url.endsWith('/api/show')
              ? { capabilities: ['embedding'] }
              : { embeddings: [[3, 4, ...Array(30).fill(0)]] },
          ),
        )
      }),
    )
    const [vector] = await embed(['where is my receipt'], 'query')
    expect(vector![0]).toBeCloseTo(0.6)
    expect(vector![1]).toBeCloseTo(0.8)
    expect(calls[1].body.input[0]).toBe(embeddingSettings().queryPrefix + 'where is my receipt')
    expect(calls[1].body.truncate).toBe(false)
    expect(calls[1].body.dimensions).toBe(32)
  })
  it('rejects zero vectors, wrong dimensions and nonlocal models before index writes', async () => {
    for (const vector of [Array(32).fill(0), [1, 2]]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async (url: string) =>
            new Response(
              JSON.stringify(
                url.endsWith('/api/show') ? { capabilities: ['embedding'] } : { embeddings: [vector] },
              ),
            ),
        ),
      )
      await expect(embed(['sample'], 'passage')).rejects.toThrow()
    }
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ remote_host: 'https://ollama.com', capabilities: ['embedding'] })),
    )
    vi.stubGlobal('fetch', request)
    await expect(embed(['sample'], 'passage')).rejects.toThrow('locally')
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('drains the queue with several batches in flight at once', async () => {
    const box = Number(
      db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','INBOX')").run().lastInsertRowid,
    )
    for (let uid = 1; uid <= 10; uid++) {
      const text = `chunk ${uid}`
      const id = Number(
        db()
          .prepare(
            'INSERT INTO messages(mailbox_id,uid,date,text,content_hash,indexed_at) VALUES(?,?,?,?,?,?)',
          )
          .run(box, uid, new Date().toISOString(), text, hash(text), new Date().toISOString())
          .lastInsertRowid,
      )
      indexChunks(id, text)
    }
    saveEmbeddingSettings({ ...embeddingSettings(), batchSize: 2, concurrency: 3 })
    let inFlight = 0
    let peak = 0
    const sizes: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: { body: string }) => {
        if (url.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['embedding'] }))
        const input: string[] = JSON.parse(options.body).input
        sizes.push(input.length)
        peak = Math.max(peak, ++inFlight)
        await new Promise(resolve => setTimeout(resolve, 20))
        inFlight--
        return new Response(JSON.stringify({ embeddings: input.map(() => [1, ...Array(31).fill(0)]) }))
      }),
    )
    const result = await processEmbeddings()
    expect(result).toMatchObject({ processed: 10 })
    expect(peak).toBe(3)
    expect(sizes.every(size => size <= 2)).toBe(true)
    expect(db().prepare(`SELECT COUNT(*) AS n FROM ${ensureEmbeddingIndex().table}`).get()).toEqual({ n: 10 })
  })
  it('resets vectors and jobs without deleting mail or tags and rejects stale acknowledgements', () => {
    const id = message()
    const tag = listTags()[0]!
    changeTags({ messageIds: [id], tagId: tag.id, action: 'apply' })
    const [stale] = claimJobs(1)
    const old = embeddingIndex()
    const reset = saveEmbeddingSettings({ ...embeddingSettings(), dimensions: 64 }, true)
    expect(reset.queued).toBe(1)
    expect(db().prepare('SELECT text FROM messages WHERE id=?').get(id)).toEqual({ text: 'kept mail' })
    expect(db().prepare('SELECT state FROM mail_annotations').get()).toEqual({ state: 'accepted' })
    completeJob(stale!, Array(32).fill(0.1))
    expect(db().prepare(`SELECT COUNT(*) AS n FROM ${ensureEmbeddingIndex().table}`).get()).toEqual({ n: 0 })
    expect(db().prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(old.table)).toBeFalsy()
  })
  it('requires explicit rebuild for semantic changes but preserves vectors for pause or endpoint changes', () => {
    message()
    const [job] = claimJobs(1)
    completeJob(job!, [1, ...Array(31).fill(0)])
    const current = embeddingSettings()
    const table = embeddingIndex().table
    expect(() => saveEmbeddingSettings({ ...current, queryPrefix: 'different' }, false)).toThrow('rebuilding')
    saveEmbeddingSettings({ ...current, enabled: false, baseUrl: 'http://ollama.ai.svc:11434' })
    expect(db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 1 })
    expect(embeddingIndex().table).toBe(table)
  })
})
