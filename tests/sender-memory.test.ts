import { testMailAccountId } from './helpers/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, hash, transaction } from '../server/lib/db'
import { changeTags, listTags, recordAnnotation, saveTag } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { aiSettings, enqueueClassification, processClassifications, saveAISettings } from '../server/lib/ai'
import { learnedSenders, senderAddress, senderMemory } from '../server/lib/sender-memory'
vi.mock('../server/lib/embeddings', () => ({ embed: async () => [[1, ...Array(383).fill(0)]] }))
let uid = 1
async function mail(sender: string, subject = 'Hello') {
  await db()
    .prepare(
      "INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','INBOX') ON CONFLICT DO NOTHING",
    )
    .run(await testMailAccountId())
  const box = (await db().prepare("SELECT id FROM mailboxes WHERE path='INBOX'").get()) as {
    id: number
  }
  const text = `${subject} ${uid}`
  return Number(
    (
      await db()
        .prepare(
          'INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,date,text,snippet,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          box.id,
          uid++,
          `<m${uid}@example.test>`,
          subject,
          sender,
          '2026-10-30T10:00:00Z',
          text,
          text,
          hash(text),
          new Date().toISOString(),
        )
    ).lastInsertRowid,
  )
}
const tagId = async (name: string) =>
  (await listTags()).find(tag => tag.name === name)?.id ??
  (await saveTag({ name, color: 'blue', description: `${name} mail`, bundle: true })).id
const annotation = async (id: number) =>
  (await db()
    .prepare('SELECT tag_id,source,state,model,reason FROM mail_annotations WHERE identity=?')
    .all(await mailIdentity(id))) as {
    tag_id: number
    source: string
    state: string
    model: string
    reason: string
  }[]
beforeEach(
  async () =>
    await transaction(async () => {
      for (const table of ['work_items', 'annotation_events', 'mail_annotations', 'messages', 'mailboxes']) {
        await db().prepare(`DELETE FROM ${table}`).run()
      }
      await saveAISettings({
        ...(await aiSettings()),
        enabled: true,
        provider: 'ollama',
        engine: 'chat',
        model: 'test:4b',
        senderMemory: true,
        senderMemoryMin: 3,
      })
    }),
)
afterEach(() => vi.unstubAllGlobals())
describe('sender memory', () => {
  it('reads the address out of a From header', () => {
    expect(senderAddress('LinkedIn <Jobs-NoReply@LinkedIn.com>')).toBe('jobs-noreply@linkedin.com')
    expect(senderAddress('alerts@bank.test')).toBe('alerts@bank.test')
    expect(senderAddress('"Doe, Jane" <jane@x.test>')).toBe('jane@x.test')
    expect(senderAddress('Undisclosed')).toBe('')
  })
  it('tags mail from a sender you consistently tag, without calling the model', async () => {
    const jobs = await tagId('Jobs')
    for (let i = 0; i < 3; i++) {
      const id = await mail(`LinkedIn ${i} <jobs-noreply@linkedin.com>`)
      await changeTags({ messageIds: [id], tagId: jobs, action: 'apply' })
    }
    const fresh = await mail('LinkedIn <jobs-noreply@linkedin.com>', 'New role for you')
    const model = vi.fn(async () => {
      throw new Error('The model must not be called')
    })
    vi.stubGlobal('fetch', model)
    await enqueueClassification([fresh])
    await processClassifications()
    expect(model).not.toHaveBeenCalled()
    expect(await annotation(fresh)).toEqual([
      expect.objectContaining({
        tag_id: jobs,
        source: 'ai',
        state: 'accepted',
        model: 'sender-memory',
        reason: 'You tagged 3 earlier messages from jobs-noreply@linkedin.com as Jobs.',
      }),
    ])
    expect(await learnedSenders(3)).toContainEqual(
      expect.objectContaining({ address: 'jobs-noreply@linkedin.com', tag: 'Jobs', yes: 3, rule: 'apply' }),
    )
  })
  it('needs enough decisions, stays per address and ignores tags it or the model applied', async () => {
    const jobs = await tagId('Jobs')
    for (let i = 0; i < 2; i++) {
      await changeTags({ messageIds: [await mail('a <jobs@linkedin.com>')], tagId: jobs, action: 'apply' })
    }
    // Tags not chosen by you never count, however many there are.
    for (let i = 0; i < 5; i++) {
      await recordAnnotation(
        await mailIdentity(await mail('a <jobs@linkedin.com>')),
        { id: jobs, name: 'Jobs' },
        'ai',
        'accepted',
        'm',
        1,
        null,
        false,
      )
    }
    expect((await senderMemory('x <jobs@linkedin.com>', 3)).apply).toEqual([])
    await changeTags({ messageIds: [await mail('a <jobs@linkedin.com>')], tagId: jobs, action: 'apply' })
    expect((await senderMemory('x <jobs@linkedin.com>', 3)).apply).toHaveLength(1)
    // Another address at the same company is a different sender.
    expect((await senderMemory('x <messages@linkedin.com>', 3)).apply).toEqual([])
  })
  it('stops suggesting a tag you keep removing for a sender, and mixed decisions do not count', async () => {
    const bills = await tagId('Bills')
    for (let i = 0; i < 3; i++) {
      await changeTags({ messageIds: [await mail('Shop <news@shop.test>')], tagId: bills, action: 'remove' })
    }
    expect([...(await senderMemory('Shop <news@shop.test>', 3)).block]).toEqual([bills])
    const fresh = await mail('Shop <news@shop.test>', 'Your invoice')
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
                      content: JSON.stringify({
                        tags: [{ tagId: bills, score: 0.97, reason: 'An invoice.' }],
                      }),
                    },
                  },
            ),
          ),
      ),
    )
    await enqueueClassification([fresh])
    await processClassifications()
    expect(await annotation(fresh)).toEqual([])
    // Three keeps and one removal is under nine in ten, so the memory leaves it to the model.
    const mixed = await tagId('Mixed')
    for (let i = 0; i < 3; i++) {
      await changeTags({ messageIds: [await mail('m <m@x.test>')], tagId: mixed, action: 'apply' })
    }
    await changeTags({ messageIds: [await mail('m <m@x.test>')], tagId: mixed, action: 'remove' })
    expect((await senderMemory('m <m@x.test>', 3)).apply).toEqual([])
  })
})
