import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { classifierRevision, aiSettings, saveAISettings } from '../server/lib/ai'
import { db } from '../server/lib/db'
import { createMailAccount } from '../server/lib/mail-accounts'
import { groupedMailQuery, listBundleMembers, listGroupedMail } from '../server/lib/mail-grouped'
import { getInboxView, saveInboxView } from '../server/lib/mail-inbox-view'
import { changeTags, listTags, recordAnnotation, reorderTags, saveTag } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { seedAccount } from '../server/lib/seed-account'
import { searchMail } from '../server/lib/search'
import { updateMailLabel } from '../server/lib/mcp-mail'
import { tagLibrary } from '../shared/tag-library'
import { createTestAccount, testMailAccountId } from './helpers/accounts'

const user = (name: string) =>
  createTestAccount({
    host: 'mail.example.test',
    port: 993,
    user: `${name}@example.test`,
    password: 'fixture',
  })
const alice = await user('grouped-alice')
const bob = await user('grouped-bob')
const perfUser = process.env.POSTROOM_GROUPED_EXPLAIN ? await user('grouped-perf') : null
afterAll(async () => {
  for (const account of [alice, bob, perfUser]) {
    if (account) await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})

async function inbox(owner: number) {
  return (
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
      .run(owner)
  ).lastInsertRowid
}

async function insertMessage(box: number, date: string, flags: string[] = [], attachments = '[]') {
  const key = randomUUID()
  return (
    await db()
      .prepare(
        `INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,date,content_hash,indexed_at,flags,attachments)
    VALUES(?,nextval('messages_id_seq'),?,'Fixture','Alice',?,?,'now',?::text::jsonb,?::text::jsonb)`,
      )
      .run(box, key, date, key, JSON.stringify(flags), attachments)
  ).lastInsertRowid
}

function messageIds(page: Awaited<ReturnType<typeof listGroupedMail>>) {
  return page.days.flatMap(day =>
    day.rows.map(row => (row.kind === 'bundle' ? row.newest.id : row.message.id)),
  )
}

describe('bundle priority and inbox preferences', () => {
  it('creates preset ranks, leaves colliding ranks stable, and preserves edits when reseeding or updating from old MCP clients', async () => {
    await bob.run(async () => {
      expect((await listTags()).map(tag => [tag.name, tag.priority, tag.bundle])).toEqual([
        ['Travel', 160, true],
        ['Personal', 100, false],
        ['Work', 90, false],
        ['Purchases', 70, true],
        ['Finance', 60, true],
        ['Newsletters', 20, true],
      ])
      for (const preset of tagLibrary) {
        const { id } = await saveTag({
          name: preset.name,
          color: preset.color,
          description: preset.description,
        })
        expect((await listTags()).find(tag => tag.id === id)).toMatchObject({
          priority: preset.priority,
          bundle: preset.bundle,
        })
      }
      const { id: first } = await saveTag({ name: 'Custom 1', color: 'blue', description: '' })
      const { id: second } = await saveTag({ name: 'Custom 2', color: 'blue', description: '' })
      expect((await listTags()).slice(-2).map(tag => [tag.id, tag.priority])).toEqual([
        [first, 0],
        [second, -10],
      ])
      const original = (await listTags()).find(tag => tag.name === 'Travel')!
      await updateMailLabel(original.id, { ...original, priority: 0, bundle: false })
      await seedAccount()
      await expect(saveTag({ name: 'travel', description: '', color: 'blue' })).rejects.toMatchObject({
        statusCode: 409,
      })
      await updateMailLabel(original.id, { name: 'Holidays', color: original.color })
      expect((await listTags()).find(tag => tag.id === original.id)).toMatchObject({
        priority: 0,
        bundle: false,
        name: 'Holidays',
        imap_keyword: original.imap_keyword,
      })
    })
  })

  it('rejects concurrent stale reorder saves, uses RLS, and leaves classifier ordering stable', async () => {
    await bob.run(async () => {
      const previousOrder = (await listTags()).map(tag => tag.id)
      const revision = await classifierRevision()
      const order = [...previousOrder].reverse()
      const results = await Promise.allSettled([
        reorderTags({ previousOrder, order }),
        reorderTags({ previousOrder, order: [...order.slice(1), order[0]!] }),
      ])
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ statusCode: 409 })
      }
      expect(await classifierRevision()).toBe(revision)
      expect((await alice.run(listTags)).map(tag => tag.name)).toEqual([
        'Travel',
        'Personal',
        'Work',
        'Purchases',
        'Finance',
        'Newsletters',
      ])
    })
  })

  it('uses the AI tagging default until each user saves an explicit view', async () => {
    await alice.run(async () => {
      expect(await getInboxView()).toEqual({ view: 'cards', choice: null })
      await saveAISettings({ ...(await aiSettings()), enabled: false })
      expect(await getInboxView()).toEqual({ view: 'classic', choice: null })
      expect(await saveInboxView({ choice: 'cards' })).toEqual({ view: 'cards', choice: 'cards' })
      expect(await getInboxView()).toEqual({ view: 'cards', choice: 'cards' })
      expect(await bob.run(getInboxView)).toEqual({ view: 'cards', choice: null })
      expect(await saveInboxView({ choice: null })).toEqual({ view: 'classic', choice: null })
    })
  })
})

describe('grouped mail', () => {
  it('uses one winning tag per copy and day across accounts with stable ordering, counts and flag-free expansion', async () => {
    await alice.run(async () => {
      const firstOwner = await testMailAccountId()
      const secondOwner = (
        await createMailAccount({
          label: '',
          email: 'second@example.test',
          host: 'mail.example.test',
          port: 993,
          security: 'tls',
          user: 'second@example.test',
          password: 'fixture',
        })
      ).id
      const box = await inbox(firstOwner)
      const secondBox = await inbox(secondOwner)
      const { id: first } = await saveTag({ name: 'First', color: 'red', description: '', priority: 1000 })
      const { id: tied } = await saveTag({ name: 'Tie', color: 'sky', description: '', priority: 1000 })
      const { id: unbundled } = await saveTag({
        name: 'Unbundled',
        color: 'blue',
        description: '',
        priority: 2000,
        bundle: false,
      })
      const older = await insertMessage(box, '2026-03-29T22:00:00Z', ['\\Seen'])
      const single = await insertMessage(box, '2026-03-30T06:00:00Z')
      const newest = await insertMessage(
        secondBox,
        '2026-03-30T09:00:00Z',
        ['\\Flagged'],
        '[{"filename":"fixture.pdf","contentType":"application/pdf","size":10}]',
      )
      const acrossMidnight = await insertMessage(box, '2026-03-29T21:59:59Z')
      const one = await insertMessage(box, '2026-03-28T23:00:00Z')
      const winterBefore = await insertMessage(box, '2026-10-24T21:59:59Z')
      const winterAfter = await insertMessage(box, '2026-10-25T22:59:59Z')
      for (const tagId of [tied, unbundled]) {
        await changeTags({ action: 'apply', tagId, messageIds: [newest, older] })
      }
      const { id: suggested } = await saveTag({
        name: 'Suggested',
        color: 'blue',
        description: '',
        priority: 3000,
      })
      await recordAnnotation(
        await mailIdentity(newest),
        { id: suggested, name: 'Suggested' },
        'ai',
        'suggested',
      )
      await recordAnnotation(await mailIdentity(newest), { id: first, name: 'First' }, 'ai', 'accepted')
      await changeTags({ action: 'apply', tagId: first, messageIds: [older] })
      await changeTags({ action: 'apply', tagId: tied, messageIds: [one, acrossMidnight] })
      const page = await listGroupedMail({ folder: 'INBOX' })
      expect(page.days.map(day => day.day)).toEqual(['2026-10-25', '2026-10-24', '2026-03-30', '2026-03-29'])
      expect(messageIds(page)).toEqual([winterAfter, winterBefore, newest, single, acrossMidnight])
      expect(page.days[2]!.rows[0]).toMatchObject({
        kind: 'bundle',
        tag: { id: first },
        total: 2,
        unread: 1,
        starred: true,
        newest: { id: newest, mailAccountId: secondOwner, sender: 'Alice', subject: 'Fixture' },
      })
      expect(page.days[3]!.rows[0]).toMatchObject({ kind: 'bundle', tag: { id: tied }, total: 2 })
      const before = await db().prepare('SELECT id,flags FROM messages ORDER BY id').all()
      expect(
        (await listBundleMembers({ day: '2026-03-30', bundleTagId: first })).messages.map(row => row.id),
      ).toEqual([newest, older])
      expect(await db().prepare('SELECT id,flags FROM messages ORDER BY id').all()).toEqual(before)
      expect(messageIds(await listGroupedMail({ folder: 'INBOX', mailAccountId: secondOwner }))).toEqual([
        newest,
      ])
      expect(
        (await listGroupedMail({ folder: 'INBOX', mailAccountId: secondOwner })).days[0]!.rows[0],
      ).toMatchObject({ kind: 'bundle', total: 1, newest: { id: newest } })
      expect(messageIds(await bob.run(() => listGroupedMail({ folder: 'INBOX' })))).toEqual([])
      for (const tagId of [tied, unbundled]) {
        const filtered = await listGroupedMail({ tagId })
        expect(messageIds(filtered)).toContain(newest)
        expect(filtered.days.flatMap(day => day.rows.map(row => row.kind))).not.toContain('bundle')
      }
      expect(messageIds(await listGroupedMail({ unread: true }))).not.toContain(older)
      expect(messageIds(await listGroupedMail({ flagged: true }))).toEqual([newest])
      expect(messageIds(await listGroupedMail({ hasAttachments: true }))).toEqual([newest])
    })
  })

  it('continues at local midnight and never recycles a displayed day after a live arrival', async () => {
    await bob.run(async () => {
      const box = await inbox(await testMailAccountId())
      const { id: tagId } = await saveTag({
        name: 'One day',
        color: 'amber',
        description: '',
        priority: 1000,
      })
      const oldest = await insertMessage(box, '2026-10-24T21:59:59Z')
      const today = await insertMessage(box, '2026-10-25T22:59:59Z')
      const laterDay = await insertMessage(box, '2026-10-25T23:00:00Z')
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at)
        SELECT ?,nextval('messages_id_seq'),'2026-10-25T00:00:00Z',g::text,'now' FROM generate_series(1,75) g`,
        )
        .run(box)
      await db()
        .prepare(
          `INSERT INTO mail_annotations(identity,tag_id,source,state,updated_at)
        SELECT DISTINCT identity,?,'manual','accepted',0 FROM messages
        WHERE date BETWEEN '2026-10-25T00:00:00Z' AND '2026-10-25T22:59:59Z'`,
        )
        .run(tagId)
      const first = await listGroupedMail({ folder: 'INBOX' })
      expect(messageIds(first)).toEqual([laterDay, today])
      expect(first.nextBeforeDay).toBe('2026-10-25')
      expect(first.days[1]!.rows[0]).toMatchObject({ kind: 'bundle', total: 76 })
      const members = await listBundleMembers({ day: '2026-10-25', bundleTagId: tagId })
      expect(members.messages).toHaveLength(50)
      const rest = await listBundleMembers({ day: '2026-10-25', bundleTagId: tagId, ...members.next })
      expect(new Set([...members.messages, ...rest.messages].map(message => message.id)).size).toBe(76)
      await insertMessage(box, '2026-10-25T22:50:00Z')
      const next = await listGroupedMail({ beforeDay: first.nextBeforeDay! })
      expect(messageIds(next)).toEqual([oldest])
      expect(next.nextBeforeDay).toBeNull()
    })
  })
})

it.skipIf(!perfUser)(
  'explains grouped mail on a 100,000-message account',
  async () => {
    await perfUser!.run(async () => {
      const box = await inbox(await testMailAccountId())
      const ids = (await listTags()).filter(tag => tag.bundle).map(tag => tag.id)
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at,snippet)
       SELECT ?,g,'2026-12-01T22:59:45Z'::timestamptz - g*interval '15 seconds',g::text,'now',repeat('x',220)
       FROM generate_series(1,100000) g`,
        )
        .run(box)
      await db()
        .prepare(
          `INSERT INTO mail_annotations(identity,tag_id,source,state,updated_at)
       SELECT identity,t.id,'manual','accepted',0 FROM messages
       JOIN mail_tags t ON t.id IN (?,?) WHERE mod(uid,4)>=1`,
        )
        .run(ids[0]!, ids[1]!)
      await db().exec('ANALYZE messages; ANALYZE mail_annotations')
      const query = await groupedMailQuery({ folder: 'INBOX' })
      const explain = await db()
        .prepare(`EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`)
        .all<{ 'QUERY PLAN': string }>(...query.params)
      console.log(explain.map(row => row['QUERY PLAN']).join('\n'))
      const last = await db().prepare('SELECT count(*) AS count FROM messages').one<{ count: number }>()
      expect(last.count).toBe(100_000)
      const grouped = await listGroupedMail({ folder: 'INBOX' })
      expect(grouped.days).toHaveLength(1)
      expect(grouped.days[0]!.rows.some(row => row.kind === 'bundle')).toBe(true)
      console.log(
        `Grouped response: ${Buffer.byteLength(JSON.stringify(grouped))} bytes; ${grouped.days[0]!.rows.length} rows`,
      )
      for (const [label, read] of [
        ['grouped', () => listGroupedMail({ folder: 'INBOX' })],
        ['classic', () => searchMail({ folder: 'INBOX', limit: 50 })],
      ] as const) {
        const times: number[] = []
        for (let index = 0; index < 10; index++) {
          const start = performance.now()
          await read()
          times.push(performance.now() - start)
        }
        console.log(`${label}: warm p95 ${times.sort((a, b) => a - b)[9]!.toFixed(1)} ms (n=10)`)
      }
    })
  },
  120_000,
)
