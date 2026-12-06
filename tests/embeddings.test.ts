import { testMailAccountId } from './helpers/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, hash } from '../server/lib/db'
import {
  embeddingSettings,
  saveEmbeddingSettings,
  ensureEmbeddingIndex,
  embeddingIndex,
  backfillEmbeddingBatch,
  backfillEmbeddings,
} from '../server/lib/embedding-config'
import { embed, processEmbeddings } from '../server/lib/embeddings'
import { claimJobs, completeJob, indexChunks } from '../server/lib/queue'
import { changeTags, listTags } from '../server/lib/tags'
beforeEach(async () => {
  await db().exec('DELETE FROM mailboxes; DELETE FROM mail_annotations; DELETE FROM work_items;')
  await saveEmbeddingSettings({ ...(await embeddingSettings()), enabled: true, dimensions: 32 }, true)
})
afterEach(() => vi.unstubAllGlobals())
async function message() {
  const box = Number(
    (
      await db()
        .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','INBOX')")
        .run(await testMailAccountId())
    ).lastInsertRowid,
  )
  const id = Number(
    (
      await db()
        .prepare('INSERT INTO messages(mailbox_id,uid,date,text,content_hash,indexed_at) VALUES(?,?,?,?,?,?)')
        .run(box, 1, new Date().toISOString(), 'kept mail', hash('kept mail'), new Date().toISOString())
    ).lastInsertRowid,
  )
  await indexChunks(id, 'kept mail')
  return id
}
describe('Ollama embeddings', () => {
  // Includes a 70k-row fixture and two backfills; allow for the two-core CI runner.
  it('backfills a large corpus with a compact database summary rather than materializing every job ID', async () => {
    const id = await message()
    await db().prepare("DELETE FROM work_items WHERE kind='embed'").run()
    await db()
      .prepare(
        `INSERT INTO chunks(message_id,ordinal,text,content_hash)
         SELECT ?,n,'synthetic backfill',md5(n::text) FROM generate_series(1,70000) n`,
      )
      .run(id)
    expect(await backfillEmbeddings()).toEqual({ queued: 70001 })
    expect(await backfillEmbeddings()).toEqual({ queued: 0 })
    expect(
      (await db().prepare("SELECT count(*) AS n FROM work_items WHERE kind='embed'").one<{ n: number }>()).n,
    ).toBe(70001)
  }, 30000)
  it('backfills bounded, idempotent batches and skips writes when durable work already exists', async () => {
    await message()
    await db().prepare("DELETE FROM work_items WHERE kind='embed'").run()
    const first = await backfillEmbeddingBatch(0, 1)
    expect(first).toMatchObject({ queued: 1, done: false })
    expect(await backfillEmbeddingBatch(first.cursor, 1)).toMatchObject({ queued: 0, done: true })
  })
  it('backfills independently of another row writer', async () => {
    await message()
    await db().prepare("DELETE FROM work_items WHERE kind='embed'").run()
    const { postgres } = await import('../server/lib/postgres')
    const { currentAccount } = await import('../server/lib/accounts')
    const account = (await currentAccount())!
    let unlock!: () => void
    let locked!: () => void
    const ready = new Promise<void>(resolve => {
      locked = resolve
    })
    const release = new Promise<void>(resolve => {
      unlock = resolve
    })
    const writer = postgres().begin(async transaction => {
      await transaction`SELECT set_config('postroom.account_id',${account.id},true)`
      await transaction`UPDATE app.app_settings SET updated_at=updated_at+1 WHERE key='tagging.seeded'`
      locked()
      await release
    })
    await ready
    try {
      expect(await backfillEmbeddingBatch()).toMatchObject({ queued: 1, done: true })
    } finally {
      unlock()
      await writer
    }
    expect(await backfillEmbeddingBatch()).toMatchObject({ queued: 0, done: true })
  })
  it('sends retrieval instructions, requests exact dimensions, rejects truncation and normalizes vectors', async () => {
    const calls: { url: string; body: { input: string[]; truncate: boolean; dimensions: number } }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(options.body)) })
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
    expect(calls[1]!.body.input[0]).toBe((await embeddingSettings()).queryPrefix + 'where is my receipt')
    expect(calls[1]!.body.truncate).toBe(false)
    expect(calls[1]!.body.dimensions).toBe(32)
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
      (
        await db()
          .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','INBOX')")
          .run(await testMailAccountId())
      ).lastInsertRowid,
    )
    for (let uid = 1; uid <= 10; uid++) {
      const text = `chunk ${uid}`
      const id = Number(
        (
          await db()
            .prepare(
              'INSERT INTO messages(mailbox_id,uid,date,text,content_hash,indexed_at) VALUES(?,?,?,?,?,?)',
            )
            .run(box, uid, new Date().toISOString(), text, hash(text), new Date().toISOString())
        ).lastInsertRowid,
      )
      await indexChunks(id, text)
    }
    await saveEmbeddingSettings({ ...(await embeddingSettings()), batchSize: 2, concurrency: 3 })
    let inFlight = 0
    let peak = 0
    const sizes: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (
          url: string,
          options: {
            body: string
          },
        ) => {
          if (url.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['embedding'] }))
          const input: string[] = JSON.parse(options.body).input
          sizes.push(input.length)
          peak = Math.max(peak, ++inFlight)
          await new Promise(resolve => setTimeout(resolve, 20))
          inFlight--
          return new Response(JSON.stringify({ embeddings: input.map(() => [1, ...Array(31).fill(0)]) }))
        },
      ),
    )
    const result = await processEmbeddings()
    expect(result).toMatchObject({ processed: 10 })
    expect(peak).toBe(3)
    expect(sizes.every(size => size <= 2)).toBe(true)
    expect(
      await db()
        .prepare(`SELECT COUNT(*) AS n FROM ${(await ensureEmbeddingIndex()).table}`)
        .get(),
    ).toEqual({ n: 10 })
  })
  it('resets vectors and jobs without deleting mail or tags and rejects stale acknowledgements', async () => {
    const id = await message()
    const tag = (await listTags())[0]!
    await changeTags({ messageIds: [id], tagId: tag.id, action: 'apply' })
    const [stale] = await claimJobs(1)
    const old = await embeddingIndex()
    const reset = await saveEmbeddingSettings({ ...(await embeddingSettings()), dimensions: 64 }, true)
    expect(reset.queued).toBe(1)
    expect(await db().prepare('SELECT text FROM messages WHERE id=?').get(id)).toEqual({ text: 'kept mail' })
    expect(await db().prepare('SELECT state FROM mail_annotations').get()).toEqual({ state: 'accepted' })
    await completeJob(stale!, Array(32).fill(0.1))
    expect(
      await db()
        .prepare(`SELECT COUNT(*) AS n FROM ${(await ensureEmbeddingIndex()).table}`)
        .get(),
    ).toEqual({ n: 0 })
    expect(await db().prepare('SELECT 1 FROM embedding_indexes WHERE key=?').get(old.key)).toBeFalsy()
  })
  it('requires explicit rebuild for semantic changes but preserves vectors for pause or endpoint changes', async () => {
    await message()
    const [job] = await claimJobs(1)
    await completeJob(job!, [1, ...Array(31).fill(0)])
    const current = await embeddingSettings()
    const table = (await embeddingIndex()).table
    await expect(
      async () => await saveEmbeddingSettings({ ...current, queryPrefix: 'different' }, false),
    ).rejects.toThrow('rebuilding')
    await saveEmbeddingSettings({ ...current, enabled: false, baseUrl: 'http://ollama.ai.svc:11434' })
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 1 })
    expect((await embeddingIndex()).table).toBe(table)
  })

  it('backfills missing embeddings when resumed and skips routine saves', async () => {
    await message()
    await db().prepare("DELETE FROM work_items WHERE kind='embed'").run()
    const current = await embeddingSettings()
    expect(await saveEmbeddingSettings(current)).toMatchObject({ queued: 0, resumed: false })
    const tuned = { ...current, batchSize: 8 }
    expect(await saveEmbeddingSettings(tuned)).toMatchObject({ queued: 0, resumed: false })
    expect(await saveEmbeddingSettings({ ...tuned, enabled: false })).toMatchObject({
      queued: 0,
      resumed: false,
    })
    expect(await saveEmbeddingSettings(tuned)).toMatchObject({ queued: 1, resumed: true })
    expect(await saveEmbeddingSettings(tuned)).toMatchObject({ queued: 0, resumed: false })
  })
})
