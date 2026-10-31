import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { db, hash, transaction } from '../server/lib/db'
import { databasePath } from '../server/lib/config'
import { changeTags, listTags, mailIdentity, saveTag, serverKeywords, bundleCounts } from '../server/lib/tags'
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
function mail(body = 'mail body', messageId = '<stable@example.test>', folder = 'INBOX') {
  db().prepare('INSERT OR IGNORE INTO mailboxes(path,name) VALUES(?,?)').run(folder, folder)
  const box = db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder) as { id: number }
  return Number(
    db()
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
      ).lastInsertRowid,
  )
}
beforeEach(() =>
  transaction(() => {
    for (const table of ['classification_jobs', 'annotation_events', 'mail_annotations', 'mailboxes']) {
      db().prepare(`DELETE FROM ${table}`).run()
    }
    saveAISettings({
      ...aiSettings(),
      enabled: true,
      engine: 'chat',
      model: 'test:4b',
      autoApply: false,
      maxCharacters: 3000,
    })
  }),
)
afterEach(() => vi.unstubAllGlobals())
afterAll(() => {
  db().close()
  rmSync(dirname(databasePath), { recursive: true, force: true })
})

describe('Durable local tags', () => {
  it('scopes bundles to mailbox paths and counts the same physical copies as the message list', async () => {
    const incoming = mail('Inbox newsletter')
    const deleted = mail('Deleted newsletter', '<deleted@example.test>', 'Deleted Items')
    const copy = mail('Inbox newsletter', '<stable@example.test>', 'Archive/2026')
    const untagged = mail('Not a newsletter')
    const tag = listTags()[0]!
    changeTags({ messageIds: [incoming, deleted], tagId: tag.id, action: 'apply' })
    const count = (scope: Parameters<typeof bundleCounts>[0]) =>
      bundleCounts(scope).find(row => row.id === tag.id)?.count || 0
    expect(count({ folder: 'INBOX' })).toBe(1)
    expect(count({ folder: 'Deleted Items' })).toBe(1)
    expect(count({ folders: ['INBOX', 'Archive/2026'] })).toBe(2)
    expect(count({ folders: [] })).toBe(0)
    expect(count({})).toBe(3)
    expect((await searchMail({ tagId: tag.id, folder: 'INBOX' })).messages.map(row => row.id)).toEqual([
      incoming,
    ])
    expect(
      (await searchMail({ tagId: tag.id, folders: ['Deleted Items'] })).messages.map(row => row.id),
    ).toEqual([deleted])
    expect((await searchMail({ tagId: tag.id })).messages.map(row => row.id).sort()).toEqual(
      [incoming, deleted, copy].sort(),
    )
    expect(getMail(untagged).tags).toHaveLength(0)
  })
  it('preserves annotations through moves and full cache deletion, and separates Message-ID collisions', () => {
    const first = mail()
    const tag = listTags()[0]!
    changeTags({ messageIds: [first], tagId: tag.id, action: 'apply' })
    db().prepare('DELETE FROM messages WHERE id=?').run(first)
    const moved = mail('mail body', '<stable@example.test>', 'Archive')
    expect(getMail(moved).tags[0]?.name).toBe(tag.name)
    const different = mail('different content with same Message-ID')
    expect(getMail(different).tags).toEqual([])
    expect(getMail(moved).history).toHaveLength(1)
  })
  it('filters accepted tags, raw server keywords and suggestions independently in every search mode', async () => {
    const first = mail()
    const second = mail('other')
    const tag = listTags()[0]!
    changeTags({ messageIds: [first], tagId: tag.id, action: 'apply' })
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen', '$label1']), second)
    const settings = aiSettings()
    enqueueClassification([second])
    const job = claimClassification()!
    finishClassification(job, { tags: [{ tagId: tag.id, score: 0.8, reason: 'test' }] }, settings)
    expect((await searchMail({ tagId: tag.id })).messages.map(row => row.id)).toEqual([first])
    expect((await searchMail({ serverKeyword: '$label1' })).messages.map(row => row.id)).toEqual([second])
    expect((await searchMail({ query: 'body', tagId: tag.id })).messages.map(row => row.id)).toEqual([first])
    expect((await searchMail({ review: true })).messages.map(row => row.id)).toEqual([second])
    expect(serverKeywords()).toEqual([{ keyword: '$label1', count: 1 }])
  })
  it('matches server keywords exactly, without treating LIKE wildcards or prefixes as matches', async () => {
    const exact = mail('exact')
    const longer = mail('longer')
    const lookalike = mail('lookalike')
    const flags = db().prepare('UPDATE messages SET flags=? WHERE id=?')
    flags.run(JSON.stringify(['50%_off']), exact)
    flags.run(JSON.stringify(['50%_offer']), longer)
    flags.run(JSON.stringify(['50xyoff']), lookalike)
    const ids = async (serverKeyword: string) =>
      (await searchMail({ serverKeyword })).messages.map(row => row.id)
    expect(await ids('50%_off')).toEqual([exact])
    expect(await ids('50%_of')).toEqual([])
  })
  it('rolls back bulk operations when a selected message is missing', () => {
    const first = mail()
    const tag = listTags()[0]!
    expect(() => changeTags({ messageIds: [first, 999999999], tagId: tag.id, action: 'apply' })).toThrow()
    expect(getMail(first).tags).toEqual([])
  })
  it('updates tag definitions and prevents ambiguous duplicate names', () => {
    const tag = listTags()[0]!
    expect(() =>
      saveTag({ name: tag.name.toLowerCase(), description: '', color: 'sky', bundle: true }),
    ).toThrow()
    const prior = classifierRevision()
    saveTag({ ...tag, description: 'Changed classifier instructions' }, tag.id)
    expect(classifierRevision()).not.toBe(prior)
  })
})

describe('Classification queue and human decisions', () => {
  it('skips junk folders, their children and junk flags before creating jobs or applying the recent limit', () => {
    mail('Spam folder', '<spam-folder@example.test>', 'Spam')
    db().prepare("UPDATE mailboxes SET special_use=? WHERE path='Spam'").run('\\Junk')
    mail('Spam child', '<spam-child@example.test>', 'Spam/Nested')
    const flagged = mail('Flagged spam')
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$JuNk']), flagged)
    const clean = mail('Actual message', '<clean@example.test>', 'Spammy business')
    const ids = (db().prepare('SELECT id FROM messages').all() as { id: number }[]).map(row => row.id)
    expect(enqueueClassification(ids)).toEqual({ queued: 1, skipped: 3 })
    expect(claimClassification()?.identity).toBe(mailIdentity(clean))
    db().exec('DELETE FROM classification_jobs')
    expect(queueRecentMail(1).queued).toBe(1)
    expect(claimClassification()?.identity).toBe(mailIdentity(clean))
  })
  it('cancels queued junk work, ignores results that became junk in flight, and permits reclassification after rescue', () => {
    const queued = mail('Queued then marked junk')
    enqueueClassification([queued])
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['Junk']), queued)
    expect(claimClassification()).toBeUndefined()
    expect((db().prepare('SELECT state FROM classification_jobs').get() as { state: string }).state).toBe(
      'cancelled',
    )
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$NotJunk']), queued)
    expect(enqueueClassification([queued]).queued).toBe(1)
    const running = claimClassification()!
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['$Junk']), queued)
    expect(
      finishClassification(
        running,
        { tags: [{ tagId: listTags()[0]!.id, score: 0.9, reason: 'stale' }] },
        aiSettings(),
      ),
    ).toBe(false)
    expect(getMail(queued).tags).toHaveLength(0)
  })
  it('hides existing junk suggestions from Needs Review while preserving manual tags and clean copies', async () => {
    const original = mail('Newsletter')
    const settings = aiSettings()
    enqueueClassification([original])
    const job = claimClassification()!
    const tag = listTags()[0]!
    finishClassification(job, { tags: [{ tagId: tag.id, score: 0.8, reason: 'Newsletter' }] }, settings)
    const copy = mail('Newsletter', '<stable@example.test>', 'Junk Mail')
    expect((await searchMail({ review: true })).messages.map(row => row.id)).toEqual([original])
    expect(classificationStatus().review).toBe(1)
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Junk']), original)
    expect((await searchMail({ review: true })).messages).toEqual([])
    expect((await searchMail({ review: true, query: 'body' })).messages).toEqual([])
    expect(classificationStatus().review).toBe(0)
    changeTags({ messageIds: [copy], tagId: tag.id, action: 'accept' })
    expect((await searchMail({ tagId: tag.id, folder: 'Junk Mail' })).messages.map(row => row.id)).toEqual([
      copy,
    ])
  })
  it('deduplicates copies, prevents double claims, and ignores expired worker results', () => {
    const first = mail()
    const copy = mail('mail body', '<stable@example.test>', 'Archive')
    const settings = aiSettings()
    const tag = listTags()[0]!
    expect(mailIdentity(first)).toBe(mailIdentity(copy))
    expect(enqueueClassification([first, copy]).queued).toBe(1)
    const old = claimClassification()!
    expect(claimClassification()).toBeUndefined()
    db().prepare('UPDATE classification_jobs SET lease_until=0 WHERE id=?').run(old.id)
    const replacement = claimClassification()!
    expect(replacement.attempts).toBe(2)
    const result = { tags: [{ tagId: tag.id, score: 0.99, reason: 'test' }] }
    expect(finishClassification(old, result, settings)).toBe(false)
    expect(getMail(first).tags).toEqual([])
    expect(finishClassification(replacement, result, settings)).toBe(true)
    expect(getMail(first).tags[0]?.state).toBe('suggested')
    expect(enqueueClassification([first]).queued).toBe(0)
  })
  it('never overrides a manual rejection or accepted manual tag', () => {
    const id = mail()
    const tags = listTags()
    const one = tags[0]!
    const two = tags[1]!
    const settings = aiSettings()
    changeTags({ messageIds: [id], tagId: one.id, action: 'remove' })
    changeTags({ messageIds: [id], tagId: two.id, action: 'apply' })
    enqueueClassification([id])
    const job = claimClassification()!
    finishClassification(
      job,
      { tags: [one, two].map(tag => ({ tagId: tag.id, score: 0.99, reason: 'model tries again' })) },
      settings,
    )
    expect(getMail(id).tags.map((tag: any) => [tag.id, tag.source, tag.state])).toEqual([
      [two.id, 'manual', 'accepted'],
    ])
  })
  it('applies above-threshold scores only when enabled and cancels results after settings change', () => {
    const id = mail()
    const tag = listTags()[0]!
    const settings = saveAISettings({ ...aiSettings(), autoApply: true })
    enqueueClassification([id])
    const first = claimClassification()!
    finishClassification(first, { tags: [{ tagId: tag.id, score: 0.99, reason: 'match' }] }, settings)
    expect(getMail(id).tags[0]?.state).toBe('accepted')
    const other = mail('new')
    enqueueClassification([other])
    const stale = claimClassification()!
    saveAISettings({ ...settings, enabled: false })
    expect(
      finishClassification(stale, { tags: [{ tagId: tag.id, score: 1, reason: 'stale' }] }, settings),
    ).toBe(false)
    expect(getMail(other).tags).toEqual([])
    expect(() => enqueueClassification([other])).toThrow()
  })
})

describe('Local Ollama adapters', () => {
  it('rejects nonlocal endpoints, credentials, cloud aliases and nonfinite settings', () => {
    const settings = aiSettings()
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
    const tags = listTags()
    const calls: any[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: any) => {
        calls.push({ url, body: JSON.parse(options.body) })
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
      { ...aiSettings(), engine: 'decision' },
    )
    expect(calls[1].url).toContain('/v1/systemone')
    expect(Object.keys(calls[1].body.questions)).toHaveLength(tags.length)
    expect(calls[1].body.state.body).toHaveLength(3000)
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
      classifyMail({ sender: '', subject: '', text: '' }, { ...aiSettings(), engine: 'decision' }),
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
    const tags = listTags()
    const lengths: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: any) => {
        if (url.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['decision'] }))
        const body = JSON.parse(options.body)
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
      { ...aiSettings(), engine: 'decision' },
    )
    expect(lengths).toEqual([3000, 1500])
    expect(result.tags[0]!.reason).toContain('Input shortened to 1500 characters')
  })
})
