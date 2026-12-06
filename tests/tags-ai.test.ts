import { testMailAccountId } from './helpers/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, hash, transaction } from '../server/lib/db'
import { changeTags, listTags, saveTag, serverKeywords, bundleCounts } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { getMail, searchMail } from '../server/lib/search'
import {
  aiSettings,
  aiSettingsSchema,
  classifierRevision,
  classifyMail,
  claimClassification,
  enqueueClassification,
  finishClassification,
  saveAISettings,
  classificationStatus,
  queueRecentMail,
} from '../server/lib/ai'
vi.mock('../server/lib/embeddings', () => ({ embed: async () => [[1, ...Array(383).fill(0)]] }))
async function mail(body = 'mail body', messageId = '<stable@example.test>', folder = 'INBOX') {
  await db()
    .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    .run(await testMailAccountId(), folder, folder)
  const box = (await db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder)) as {
    id: number
  }
  return Number(
    (
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,date,text,snippet,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          box.id,
          Math.floor(Math.random() * 1e8),
          messageId,
          'Order confirmation',
          'Shop <orders@example.test>',
          '2026-10-30T10:00:00Z',
          body,
          body,
          hash(body),
          new Date().toISOString(),
        )
    ).lastInsertRowid,
  )
}
beforeEach(
  async () =>
    await transaction(async () => {
      for (const table of ['work_items', 'annotation_events', 'mail_annotations', 'mailboxes']) {
        await db().prepare(`DELETE FROM ${table}`).run()
      }
      await saveAISettings({
        ...(await aiSettings()),
        enabled: true,
        engine: 'chat',
        model: 'test:4b',
        autoApply: false,
        maxCharacters: 3000,
      })
    }),
)
afterEach(() => vi.unstubAllGlobals())
describe('Durable local tags', () => {
  it('scopes bundles to mailbox paths and counts the same physical copies as the message list', async () => {
    const incoming = await mail('Inbox newsletter')
    const deleted = await mail('Deleted newsletter', '<deleted@example.test>', 'Deleted Items')
    const copy = await mail('Inbox newsletter', '<stable@example.test>', 'Archive/2026')
    const untagged = await mail('Not a newsletter')
    const tag = (await listTags())[0]!
    await changeTags({ messageIds: [incoming, deleted], tagId: tag.id, action: 'apply' })
    const count = async (scope: Parameters<typeof bundleCounts>[0]) =>
      (await bundleCounts(scope)).find(row => row.id === tag.id)?.count || 0
    expect(await count({ folder: 'INBOX' })).toBe(1)
    expect(await count({ folder: 'Deleted Items' })).toBe(1)
    const boxes = await db()
      .prepare("SELECT id FROM mailboxes WHERE path IN ('INBOX','Archive/2026')")
      .all<{ id: number }>()
    expect(await count({ mailboxIds: boxes.map(box => box.id) })).toBe(2)
    expect(await count({ mailboxIds: [] })).toBe(0)
    expect(await count({})).toBe(3)
    expect((await searchMail({ tagId: tag.id, folder: 'INBOX' })).messages.map(row => row.id)).toEqual([
      incoming,
    ])
    expect(
      (await searchMail({ tagId: tag.id, folders: ['Deleted Items'] })).messages.map(row => row.id),
    ).toEqual([deleted])
    expect((await searchMail({ tagId: tag.id })).messages.map(row => row.id).sort()).toEqual(
      [incoming, deleted, copy].sort(),
    )
    expect((await getMail(untagged)).tags).toHaveLength(0)
  })
  it('preserves annotations through moves and full cache deletion, and separates Message-ID collisions', async () => {
    const first = await mail()
    const tag = (await listTags())[0]!
    await changeTags({ messageIds: [first], tagId: tag.id, action: 'apply' })
    await db().prepare('DELETE FROM messages WHERE id=?').run(first)
    const moved = await mail('mail body', '<stable@example.test>', 'Archive')
    expect((await getMail(moved)).tags[0]?.name).toBe(tag.name)
    const different = await mail('different content with same Message-ID')
    expect((await getMail(different)).tags).toEqual([])
    expect((await getMail(moved)).history).toHaveLength(1)
  })
  it('filters accepted tags, raw server keywords and suggestions independently in every search mode', async () => {
    const first = await mail()
    const second = await mail('other')
    const tag = (await listTags())[0]!
    await changeTags({ messageIds: [first], tagId: tag.id, action: 'apply' })
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen', '$label1']), second)
    const settings = await aiSettings()
    await enqueueClassification([second])
    const job = (await claimClassification())!
    await finishClassification(job, { tags: [{ tagId: tag.id, score: 0.8, reason: 'test' }] }, settings)
    expect((await searchMail({ tagId: tag.id })).messages.map(row => row.id)).toEqual([first])
    expect((await searchMail({ serverKeyword: '$label1' })).messages.map(row => row.id)).toEqual([second])
    expect((await searchMail({ query: 'body', tagId: tag.id })).messages.map(row => row.id)).toEqual([first])
    expect((await searchMail({ review: true })).messages.map(row => row.id)).toEqual([second])
    expect(await serverKeywords()).toEqual([{ keyword: '$label1', count: 1 }])
  })
  it('matches server keywords exactly, without treating LIKE wildcards or prefixes as matches', async () => {
    const exact = await mail('exact')
    const longer = await mail('longer')
    const lookalike = await mail('lookalike')
    const flags = db().prepare('UPDATE messages SET flags=? WHERE id=?')
    await flags.run(JSON.stringify(['50%_off']), exact)
    await flags.run(JSON.stringify(['50%_offer']), longer)
    await flags.run(JSON.stringify(['50xyoff']), lookalike)
    const ids = async (serverKeyword: string) =>
      (await searchMail({ serverKeyword })).messages.map(row => row.id)
    expect(await ids('50%_off')).toEqual([exact])
    expect(await ids('50%_of')).toEqual([])
  })
  it('rolls back bulk operations when a selected message is missing', async () => {
    const first = await mail()
    const tag = (await listTags())[0]!
    await expect(
      async () => await changeTags({ messageIds: [first, 999999999], tagId: tag.id, action: 'apply' }),
    ).rejects.toThrow()
    expect((await getMail(first)).tags).toEqual([])
  })
  it('updates tag definitions and prevents ambiguous duplicate names', async () => {
    const tag = (await listTags())[0]!
    await expect(
      async () =>
        await saveTag({ name: tag.name.toLowerCase(), description: '', color: 'sky', bundle: true }),
    ).rejects.toThrow()
    const prior = await classifierRevision()
    await saveTag({ ...tag, description: 'Changed classifier instructions' }, tag.id)
    expect(await classifierRevision()).not.toBe(prior)
  })
})
describe('Classification queue and human decisions', () => {
  it('skips junk folders, their children and junk flags before creating jobs or applying the recent limit', async () => {
    await mail('Spam folder', '<spam-folder@example.test>', 'Spam')
    await db().prepare("UPDATE mailboxes SET special_use=? WHERE path='Spam'").run('\\Junk')
    await mail('Spam child', '<spam-child@example.test>', 'Spam/Nested')
    const flagged = await mail('Flagged spam')
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$JuNk']), flagged)
    const clean = await mail('Actual message', '<clean@example.test>', 'Spammy business')
    const ids = (
      (await db().prepare('SELECT id FROM messages').all()) as {
        id: number
      }[]
    ).map(row => row.id)
    expect(await enqueueClassification(ids)).toEqual({ queued: 1, skipped: 3 })
    expect((await claimClassification())?.identity).toBe(await mailIdentity(clean))
    await db().exec('DELETE FROM work_items')
    expect((await queueRecentMail(1)).queued).toBe(1)
    expect((await claimClassification())?.identity).toBe(await mailIdentity(clean))
  })
  it('cancels queued junk work, ignores results that became junk in flight, and permits reclassification after rescue', async () => {
    const queued = await mail('Queued then marked junk')
    await enqueueClassification([queued])
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['Junk']), queued)
    expect(await claimClassification()).toBeUndefined()
    expect(
      (
        (await db().prepare("SELECT state FROM work_items WHERE kind='classify'").get()) as {
          state: string
        }
      ).state,
    ).toBe('cancelled')
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$NotJunk']), queued)
    expect((await enqueueClassification([queued])).queued).toBe(1)
    const running = (await claimClassification())!
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$Junk']), queued)
    expect(
      await finishClassification(
        running,
        { tags: [{ tagId: (await listTags())[0]!.id, score: 0.9, reason: 'stale' }] },
        await aiSettings(),
      ),
    ).toBe(false)
    expect((await getMail(queued)).tags).toHaveLength(0)
  })
  it('hides existing junk suggestions from Needs Review while preserving manual tags and clean copies', async () => {
    const original = await mail('Newsletter')
    const settings = await aiSettings()
    await enqueueClassification([original])
    const job = (await claimClassification())!
    const tag = (await listTags())[0]!
    await finishClassification(job, { tags: [{ tagId: tag.id, score: 0.8, reason: 'Newsletter' }] }, settings)
    const copy = await mail('Newsletter', '<stable@example.test>', 'Junk Mail')
    expect((await searchMail({ review: true })).messages.map(row => row.id)).toEqual([original])
    expect((await classificationStatus()).review).toBe(1)
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Junk']), original)
    expect((await searchMail({ review: true })).messages).toEqual([])
    expect((await searchMail({ review: true, query: 'body' })).messages).toEqual([])
    expect((await classificationStatus()).review).toBe(0)
    await changeTags({ messageIds: [copy], tagId: tag.id, action: 'accept' })
    expect((await searchMail({ tagId: tag.id, folder: 'Junk Mail' })).messages.map(row => row.id)).toEqual([
      copy,
    ])
  })
  it('deduplicates copies, prevents double claims, and ignores expired worker results', async () => {
    const first = await mail()
    const copy = await mail('mail body', '<stable@example.test>', 'Archive')
    const settings = await aiSettings()
    const tag = (await listTags())[0]!
    expect(await mailIdentity(first)).toBe(await mailIdentity(copy))
    expect((await enqueueClassification([first, copy])).queued).toBe(1)
    const old = (await claimClassification())!
    expect(await claimClassification()).toBeUndefined()
    await db().prepare('UPDATE work_items SET lease_until=0 WHERE id=?').run(old.id)
    const replacement = (await claimClassification())!
    expect(replacement.attempts).toBe(2)
    const result = { tags: [{ tagId: tag.id, score: 0.99, reason: 'test' }] }
    expect(await finishClassification(old, result, settings)).toBe(false)
    expect((await getMail(first)).tags).toEqual([])
    expect(await finishClassification(replacement, result, settings)).toBe(true)
    expect((await getMail(first)).tags[0]?.state).toBe('suggested')
    expect((await enqueueClassification([first])).queued).toBe(0)
  })
  it('never overrides a manual rejection or accepted manual tag', async () => {
    const id = await mail()
    const tags = await listTags()
    const one = tags[0]!
    const two = tags[1]!
    const settings = await aiSettings()
    await changeTags({ messageIds: [id], tagId: one.id, action: 'remove' })
    await changeTags({ messageIds: [id], tagId: two.id, action: 'apply' })
    await enqueueClassification([id])
    const job = (await claimClassification())!
    await finishClassification(
      job,
      { tags: [one, two].map(tag => ({ tagId: tag.id, score: 0.99, reason: 'model tries again' })) },
      settings,
    )
    expect((await getMail(id)).tags.map(tag => [tag.id, tag.source, tag.state])).toEqual([
      [two.id, 'manual', 'accepted'],
    ])
  })
  it('applies above-threshold scores only when enabled and cancels results after settings change', async () => {
    const id = await mail()
    const tag = (await listTags())[0]!
    const settings = await saveAISettings({ ...(await aiSettings()), autoApply: true })
    await enqueueClassification([id])
    const first = (await claimClassification())!
    await finishClassification(first, { tags: [{ tagId: tag.id, score: 0.99, reason: 'match' }] }, settings)
    expect((await getMail(id)).tags[0]?.state).toBe('accepted')
    const other = await mail('new')
    await enqueueClassification([other])
    const stale = (await claimClassification())!
    await saveAISettings({ ...settings, enabled: false })
    expect(
      await finishClassification(stale, { tags: [{ tagId: tag.id, score: 1, reason: 'stale' }] }, settings),
    ).toBe(false)
    expect((await getMail(other)).tags).toEqual([])
    await expect(async () => await enqueueClassification([other])).rejects.toThrow()
  })
})
describe('Local Ollama adapters', () => {
  it('rejects nonlocal endpoints, credentials, cloud aliases and nonfinite settings', async () => {
    const settings = await aiSettings()
    for (const baseUrl of [
      'http://example.com',
      'http://127.0.0.1.evil.test',
      'http://user:pass@localhost',
      'http://localhost/path',
    ]) {
      expect(aiSettingsSchema.safeParse({ ...settings, baseUrl }).success).toBe(false)
    }
    expect(aiSettingsSchema.safeParse({ ...settings, model: 'test:cloud' }).success).toBe(false)
    expect(aiSettingsSchema.safeParse({ ...settings, threshold: NaN }).success).toBe(false)
  })
  it('uses System One Boolean scores for multilabel decisions and rejects malformed scores', async () => {
    const tags = await listTags()
    const calls: { url: string; body: { questions: Record<string, unknown>; state: { body: string } } }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(options.body)) })
        return new Response(
          JSON.stringify(
            url.endsWith('/api/show')
              ? { capabilities: ['decision'] }
              : {
                  answers: Object.fromEntries(
                    tags.map((tag, index) => [
                      `tag_${tag.id}`,
                      { type: 'noul', noul: index === 0 ? 0.96 : 0.02 },
                    ]),
                  ),
                },
          ),
        )
      }),
    )
    const result = await classifyMail(
      { sender: 'Store', subject: 'Order', text: 'x'.repeat(5000) },
      { ...(await aiSettings()), engine: 'decision' },
    )
    expect(calls[1]!.url).toContain('/v1/systemone')
    expect(Object.keys(calls[1]!.body.questions)).toHaveLength(tags.length)
    expect(calls[1]!.body.state.body).toHaveLength(3000)
    expect(result.tags).toEqual([
      {
        tagId: tags[0]!.id,
        score: 0.96,
        reason: `Decision model matched the definition of ${tags[0]!.name}.`,
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: string) =>
          new Response(
            JSON.stringify(url.endsWith('/api/show') ? { capabilities: ['decision'] } : { answers: {} }),
          ),
      ),
    )
    await expect(
      classifyMail({ sender: '', subject: '', text: '' }, { ...(await aiSettings()), engine: 'decision' }),
    ).rejects.toThrow()
  })
  it('validates chat JSON against allowed tag IDs and does not fall back to a remote model', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: string) =>
          new Response(
            JSON.stringify(
              url.endsWith('/api/show')
                ? { capabilities: ['completion'] }
                : {
                    done: true,
                    message: {
                      content: JSON.stringify({ tags: [{ tagId: 999999, score: 0.99, reason: 'invented' }] }),
                    },
                  },
            ),
          ),
      ),
    )
    await expect(classifyMail({ sender: '', subject: '', text: '' })).rejects.toThrow('unknown')
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ remote_host: 'https://ollama.com', capabilities: ['completion'] })),
    )
    vi.stubGlobal('fetch', fetcher)
    await expect(classifyMail({ sender: '', subject: '', text: '' })).rejects.toThrow('remotely')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('retries an oversized decision input with less text and discloses the reduced evidence', async () => {
    const tags = await listTags()
    const lengths: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        if (url.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['decision'] }))
        const body = JSON.parse(String(options.body)) as { state: { body: string } }
        lengths.push(body.state.body.length)
        if (lengths.length === 1) {
          return new Response(
            JSON.stringify({
              error: 'input (4419 tokens) is too large to process. increase the physical batch size',
            }),
            { status: 400 },
          )
        }
        return new Response(
          JSON.stringify({
            answers: Object.fromEntries(
              tags.map((tag, index) => [`tag_${tag.id}`, { type: 'noul', noul: index === 0 ? 0.99 : 0.01 }]),
            ),
          }),
        )
      }),
    )
    const result = await classifyMail(
      { sender: 'Store', subject: 'Order', text: 'x'.repeat(6000) },
      { ...(await aiSettings()), engine: 'decision' },
    )
    expect(lengths).toEqual([3000, 1500])
    expect(result.tags[0]!.reason).toContain('Input shortened to 1500 characters')
  })
})
