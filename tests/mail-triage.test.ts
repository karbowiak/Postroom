import { randomUUID } from 'node:crypto'
import type { ImapFlow } from 'imapflow'
import { afterAll, expect, it, vi } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { db } from '../server/lib/db'
import { createMailAccount, scopedMailAccount } from '../server/lib/mail-accounts'
import { undoMailAction } from '../server/lib/mail-actions'
import { recoverMovedMail } from '../server/lib/mail-recovery'
import { changeTags, saveTag } from '../server/lib/tags'
import { executeTriage, previewTriage, triageStatus } from '../server/lib/mail-triage'
import { createTestAccount } from './helpers/accounts'

const connect = (user: string) => ({
  label: user,
  email: user,
  host: 'mail.example.test',
  port: 993,
  security: 'tls' as const,
  user,
  password: 'fixture',
})
const alice = await createTestAccount({ ...connect('triage-alice@example.test'), password: '' })
const bob = await createTestAccount({ ...connect('triage-bob@example.test'), password: '' })
afterAll(async () => {
  for (const account of [alice, bob]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})

async function boxes(user: string, archive?: string) {
  const { id } = await createMailAccount(connect(user))
  const sql = db().prepare(
    "INSERT INTO mailboxes(mail_account_id,path,name,special_use,uid_validity) VALUES(?,?,?,?,'20')",
  )
  const inbox = (await sql.run(id, 'INBOX', 'Inbox', null)).lastInsertRowid
  const archiveId = archive ? (await sql.run(id, archive, archive, '\\Archive')).lastInsertRowid : null
  return { id, inbox, archive, archiveId }
}

async function message(mailbox: number, uid: number, flags: string[] = [], date = '2026-03-29T21:59:59Z') {
  return (
    await db()
      .prepare(
        `INSERT INTO messages(mailbox_id,uid,message_id,date,flags,content_hash,indexed_at)
    VALUES(?,?,?, ?,?, ?,'now')`,
      )
      .run(mailbox, uid, `<${uid}@example.test>`, date, JSON.stringify(flags), `fixture-${uid}`)
  ).lastInsertRowid
}

function remote(inbox: Map<number, string[]>, archive: string, uncertain = -1, failed = -1) {
  let path = 'INBOX'
  let nextUid = 1000
  const folders = new Map([
    ['INBOX', inbox],
    [archive, new Map<number, string[]>()],
  ])
  const remote = {
    capabilities: new Set(['MOVE', 'UIDPLUS']),
    mailbox: { uidValidity: 20n },
    connect: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    close: vi.fn(),
    getMailboxLock: vi.fn(async (folder: string) => {
      path = folder
      return { release: () => {} }
    }),
    status: vi.fn(async () => ({ uidValidity: 20n })),
    fetchOne: vi.fn(async (uid: number) => {
      if (uid === failed) throw new Error('The server refused the read.')
      const flags = folders.get(path)?.get(uid)
      return flags && { uid, flags: new Set(flags) }
    }),
    messageMove: vi.fn(async (uid: number, target: string) => {
      const flags = folders.get(path)!.get(uid)!
      folders.get(path)!.delete(uid)
      folders.get(target)!.set(++nextUid, flags)
      if (uid === uncertain) throw new Error('Response connection lost')
      return { uidMap: new Map([[uid, nextUid]]), uidValidity: 20n }
    }),
  }
  return { client: remote as unknown as ImapFlow, moves: remote.messageMove, folders }
}

it('archives only snapshot members, per account and in batches of at most 100', async () => {
  await alice.run(async () => {
    const first = await boxes('triage-first@example.test', 'Archive One')
    const second = await boxes('triage-second@example.test', 'Archive Two')
    const third = await boxes('triage-third@example.test')
    const old = await message(first.inbox, 1)
    await db()
      .prepare(
        `INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at)
       SELECT ?,g,'2026-03-29T21:59:59Z',g::text,'now' FROM generate_series(2,103) g`,
      )
      .run(first.inbox)
    await message(first.inbox, 104, ['\\Flagged'])
    await message(first.inbox, 105, [], '2026-03-29T22:00:00Z')
    await message(first.inbox, 107, ['\\FLAGGED'])
    await message(second.inbox, 1, ['\\Seen'])
    await message(third.inbox, 1)
    const scope = { day: '2026-03-29' }
    expect(await previewTriage({ ...scope, flagged: true })).toMatchObject({
      eligible: 0,
      pinned: 1,
      nextBatch: null,
    })
    const review = await previewTriage(scope)
    expect(review).toMatchObject({
      confirmed: false,
      eligible: 104,
      pinned: 2,
      unavailable: 1,
      remaining: 104,
      nextBatch: 1,
    })
    expect(review.accounts).toEqual([
      { mailAccountId: first.id, archiveFolder: first.archive, eligible: 103, pinned: 2, unavailable: 0 },
      { mailAccountId: second.id, archiveFolder: second.archive, eligible: 1, pinned: 0, unavailable: 0 },
      { mailAccountId: third.id, archiveFolder: null, eligible: 0, pinned: 0, unavailable: 1 },
    ])
    await expect(bob.run(() => triageStatus(review.id))).rejects.toMatchObject({ statusCode: 404 })
    await expect(bob.run(() => executeTriage(review.id, 1))).rejects.toMatchObject({ statusCode: 404 })
    const arrival = await message(first.inbox, 106)
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Flagged']), old)
    const a = remote(new Map(Array.from({ length: 103 }, (_, i) => [i + 1, []])), first.archive!)
    const b = remote(new Map([[1, ['\\Seen']]]), second.archive!)
    const makeClient = () => (scopedMailAccount()?.id === first.id ? a.client : b.client)
    await expect(executeTriage(review.id, 2, makeClient)).rejects.toMatchObject({ statusCode: 409 })
    const duplicates = await Promise.allSettled([
      executeTriage(review.id, 1, makeClient),
      executeTriage(review.id, 1, makeClient),
    ])
    expect(duplicates.some(result => result.status === 'fulfilled')).toBe(true)
    for (const result of duplicates) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ statusCode: 409 })
    }
    expect(await executeTriage(review.id, 1, makeClient)).toMatchObject({
      archived: 100,
      remaining: 4,
      nextBatch: 2,
    })
    expect(a.moves).toHaveBeenCalledTimes(100)
    expect(await executeTriage(review.id, 2, makeClient)).toMatchObject({
      archived: 102,
      skipped: 1,
      remaining: 1,
    })
    const final = await executeTriage(review.id, 3, makeClient)
    expect(final).toMatchObject({
      archived: 103,
      skipped: 1,
      failed: 0,
      uncertain: 0,
      remaining: 0,
      nextBatch: null,
    })
    expect(a.moves.mock.calls.every(([, target]) => target === first.archive)).toBe(true)
    expect(b.moves.mock.calls).toEqual([[1, second.archive, { uid: true }]])
    expect(await db().prepare('SELECT mailbox_id FROM messages WHERE id=?').get(arrival)).toEqual({
      mailbox_id: first.inbox,
    })
    const undoId = final.undoActionIds.at(-1)!
    await undoMailAction(undoId, randomUUID(), makeClient)
    expect((await triageStatus(review.id)).undoActionIds).not.toContain(undoId)
    expect(b.folders.get('INBOX')?.get(1002)).toEqual(['\\Seen'])
  })
}, 60_000)

it('revalidates membership and live flags, reports partial and uncertain moves, and undoes only confirmed matches', async () => {
  await bob.run(async () => {
    const mail = await boxes('triage-partial@example.test', 'Archive')
    const { id: low } = await saveTag({ name: 'Low', color: 'blue', description: '', priority: 100 })
    const { id: high } = await saveTag({ name: 'High', color: 'blue', description: '', priority: 200 })
    const confirmed = await message(mail.inbox, 1)
    const lost = await message(mail.inbox, 2)
    const changed = await message(mail.inbox, 3)
    const reprioritized = await message(mail.inbox, 4)
    const missing = await message(mail.inbox, 5)
    const pinned = await message(mail.inbox, 6, ['\\Flagged'])
    const newer = await message(mail.inbox, 7)
    const refused = await message(mail.inbox, 8)
    await changeTags({
      action: 'apply',
      tagId: low,
      messageIds: [confirmed, lost, changed, reprioritized, missing, pinned, newer, refused],
    })
    const review = await previewTriage({ day: '2026-03-29', unread: true, bundleTagId: low })
    expect(review).toMatchObject({ eligible: 7, pinned: 1 })
    await changeTags({ action: 'apply', tagId: high, messageIds: [reprioritized] })
    expect(await previewTriage({ day: '2026-03-29', unread: true, tagId: low })).toMatchObject({
      eligible: 7,
      pinned: 1,
    })
    await db().prepare('DELETE FROM messages WHERE id=?').run(missing)
    const fake = remote(
      new Map([
        [1, []],
        [2, []],
        [3, ['\\Flagged']],
        [4, []],
        [7, []],
        [8, []],
      ]),
      mail.archive!,
      2,
      8,
    )
    const result = await executeTriage(review.id, 1, () => fake.client)
    expect(result).toMatchObject({ archived: 2, skipped: 3, failed: 1, uncertain: 1, remaining: 0 })
    expect(fake.moves.mock.calls.map(([uid]) => uid)).toEqual([7, 2, 1])
    await executeTriage(review.id, 1, () => fake.client)
    expect(fake.moves).toHaveBeenCalledTimes(3)
    // A newer change protects one of the confirmed messages. The lost MOVE has no Undo target yet.
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen']), newer)
    const undo = await undoMailAction(result.undoActionIds[0]!, randomUUID(), () => fake.client)
    expect(undo).toMatchObject({ results: [{ state: 'skipped' }, { state: 'done' }] })
    expect(fake.moves.mock.calls.map(([uid]) => uid)).toEqual([7, 2, 1, 1003])
    expect(
      await recoverMovedMail('Archive', mail.archiveId!, 1002, '<2@example.test>', 'fixture-2', []),
    ).toBe(lost)
    expect(await triageStatus(review.id)).toMatchObject({ archived: 3, uncertain: 0, skipped: 3 })
  })
}, 60_000)

it('expires an unconfirmed review and never replays a recorded action after interruption', async () => {
  await alice.run(async () => {
    const mail = await boxes('triage-interrupted@example.test', 'Archive')
    const messageId = await message(mail.inbox, 1, [], '2027-01-03T11:00:00Z')
    const expired = await previewTriage({ day: '2027-01-03' })
    await db().prepare('UPDATE mail_triage SET expires_at=0 WHERE id=?').run(expired.id)
    const makeClient = vi.fn(() => remote(new Map([[1, []]]), mail.archive!).client)
    await expect(executeTriage(expired.id, 1, makeClient)).rejects.toMatchObject({ statusCode: 410 })
    const interrupted = await previewTriage({ day: '2027-01-03' })
    const batch = await db()
      .prepare('SELECT request_id FROM mail_triage_batches WHERE operation_id=?')
      .one<{ request_id: string }>(interrupted.id)
    await db()
      .prepare(
        "INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at) VALUES(?,?,'archive','running',?,?)",
      )
      .run(
        randomUUID(),
        batch.request_id,
        JSON.stringify({
          messageIds: [messageId],
          folder: mail.archive,
          mailAccountId: mail.id,
          bulkArchive: true,
        }),
        Date.now(),
      )
    expect(await executeTriage(interrupted.id, 1, makeClient)).toMatchObject({
      confirmed: true,
      uncertain: 1,
      archived: 0,
      remaining: 0,
      undoActionIds: [],
    })
    expect(makeClient).not.toHaveBeenCalled()
  })
})

it('offers Undo again when reconciliation confirms a move after the first Undo', async () => {
  await bob.run(async () => {
    const mail = await boxes('triage-recovered@example.test', 'Archive')
    const day = '2027-01-04'
    const lost = await message(mail.inbox, 1, [], day)
    await message(mail.inbox, 2, [], day)
    const fake = remote(
      new Map([
        [1, []],
        [2, []],
      ]),
      mail.archive!,
      1,
    )
    const makeClient = () => fake.client
    const review = await previewTriage({ day })
    const moved = await executeTriage(review.id, 1, makeClient)
    const actionId = moved.undoActionIds[0]!
    const undoRequest = randomUUID()
    await undoMailAction(actionId, undoRequest, makeClient)
    expect((await triageStatus(review.id)).undoActionIds).toEqual([])
    expect(
      await recoverMovedMail('Archive', mail.archiveId!, 1002, '<1@example.test>', 'fixture-1', []),
    ).toBe(lost)
    expect((await triageStatus(review.id)).undoActionIds).toEqual([actionId])
    await undoMailAction(actionId, undoRequest, makeClient)
    expect((await triageStatus(review.id)).undoActionIds).toEqual([])
    expect(fake.moves.mock.calls.map(([uid]) => uid)).toEqual([2, 1, 1001, 1002])
  })
})
