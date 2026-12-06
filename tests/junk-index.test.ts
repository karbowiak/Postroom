import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { authDb } from '../server/lib/accounts'
import { db } from '../server/lib/db'
import { syncMailbox } from '../server/lib/mail'
import { reconcileJunkIndex } from '../server/lib/junk-index'
import { createTestAccount, testMailAccountId } from './helpers/accounts'

const account = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'junk-index@example.test',
  password: 'fixture',
})
afterAll(async () => {
  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
})

/** A read-only IMAP folder with the given messages; flags per UID. */
function folder(messages: Record<number, string[]>) {
  const uids = Object.keys(messages).map(Number)
  return {
    mailbox: { uidValidity: 7n, exists: uids.length },
    getMailboxLock: async () => ({ release() {} }),
    search: async () => uids,
    async *fetch(request: number[] | string, query: { source?: boolean }) {
      for (const uid of typeof request === 'string' ? uids : request) {
        yield {
          uid,
          flags: new Set(messages[uid]),
          internalDate: new Date('2026-11-01T10:00:00Z'),
          size: 100,
          ...(query.source
            ? {
                source: Buffer.from(
                  `From: sender@example.test\r\nTo: me@example.test\r\nMessage-ID: <junk-${uid}@example.test>\r\nSubject: Offer ${uid}\r\n\r\nBody ${uid}`,
                ),
              }
            : {}),
        }
      }
    },
  } as unknown as ImapFlow
}
const chunkCount = async (subject: string) =>
  Number(
    (await db()
      .prepare(
        'SELECT count(c.id) AS n FROM messages m LEFT JOIN chunks c ON c.message_id=m.id WHERE m.subject=?',
      )
      .get<{ n: number }>(subject))!.n,
  )
const box = async (path: string) =>
  Number((await db().prepare('SELECT id FROM mailboxes WHERE path=?').get<{ id: number }>(path))!.id)
const move = async (subject: string, path: string) =>
  await db()
    .prepare('UPDATE messages SET mailbox_id=? WHERE subject=?')
    .run(await box(path), subject)

beforeEach(() =>
  account.run(async () => {
    await db().exec('DELETE FROM mailboxes')
    for (const [path, use] of [
      ['INBOX', null],
      ['Junk', '\\Junk'],
      ['Junk/Older', null],
    ] as const) {
      await db()
        .prepare(
          'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,?,?,?,?)',
        )
        .run(await testMailAccountId(), path, path, '7', use)
    }
  }),
)

describe('Junk and the semantic index', () => {
  it('indexes new mail but writes no chunks for junk folders, their subfolders or junk flags', () =>
    account.run(async () => {
      await syncMailbox(folder({ 1: [], 2: ['$Junk'] }), 'INBOX')
      await syncMailbox(folder({ 3: [] }), 'Junk')
      await syncMailbox(folder({ 4: [] }), 'Junk/Older')
      expect(await chunkCount('Offer 1')).toBe(1)
      expect(await chunkCount('Offer 2')).toBe(0)
      expect(await chunkCount('Offer 3')).toBe(0)
      expect(await chunkCount('Offer 4')).toBe(0)
      // Nothing waits to be embedded for junk.
      const queued = await db()
        .prepare("SELECT count(*) AS n FROM work_items WHERE kind='embed'")
        .get<{ n: number }>()
      expect(Number(queued!.n)).toBe(1)
    }))

  it('removes chunks when mail moves into junk and indexes it again when it leaves', () =>
    account.run(async () => {
      await syncMailbox(folder({ 1: [] }), 'INBOX')
      await syncMailbox(folder({ 3: [] }), 'Junk')
      await move('Offer 1', 'Junk')
      await move('Offer 3', 'INBOX')
      expect(await reconcileJunkIndex()).toEqual({ removed: 1, indexed: 1 })
      expect(await chunkCount('Offer 1')).toBe(0)
      expect(await chunkCount('Offer 3')).toBe(1)
      const text = await db()
        .prepare('SELECT c.text FROM chunks c JOIN messages m ON m.id=c.message_id WHERE m.subject=?')
        .get<{ text: string }>('Offer 3')
      expect(text!.text).toBe('Subject: Offer 3\nFrom: sender@example.test\nTo: me@example.test\n\nBody 3')
      expect(await reconcileJunkIndex()).toEqual({ removed: 0, indexed: 0 })
    }))

  it('follows a junk flag that sync sets or clears', () =>
    account.run(async () => {
      await syncMailbox(folder({ 1: [] }), 'INBOX')
      await syncMailbox(folder({ 1: ['Junk'] }), 'INBOX')
      await reconcileJunkIndex()
      expect(await chunkCount('Offer 1')).toBe(0)
      await syncMailbox(folder({ 1: ['NonJunk'] }), 'INBOX')
      await reconcileJunkIndex()
      expect(await chunkCount('Offer 1')).toBe(1)
    }))
})
