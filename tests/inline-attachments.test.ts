import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { authDb } from '../server/lib/accounts'
import { db, hash } from '../server/lib/db'
import { checkInlineAttachments, inlineCheckDue } from '../server/lib/inline-attachments'
import { markInline, structureInlineParts, syncedInline } from '../server/lib/attachment-inline'
import { listMailFiles } from '../server/lib/mail-files'
import { searchMail } from '../server/lib/search'
import { createTestAccount, testMailAccountId } from './helpers/accounts'

const network = vi.hoisted(() => ({ make: vi.fn() }))
vi.mock('../server/lib/mail', async original => ({
  ...(await original<typeof import('../server/lib/mail')>()),
  imapClient: network.make,
}))
const { syncMailbox } = await import('../server/lib/mail')

const account = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'inline@example.test',
  password: 'fixture',
})
afterAll(async () => {
  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
})

const png = 'iVBORw0KGgo='
const signedMail = [
  'From: sender@example.test',
  'To: me@example.test',
  'Message-ID: <inline-1@example.test>',
  'Subject: Signed',
  'Content-Type: multipart/mixed; boundary="m"',
  '',
  '--m',
  'Content-Type: multipart/related; boundary="r"',
  '',
  '--r',
  'Content-Type: text/html',
  '',
  '<p>Hello <img src="cid:logo@example.test"></p>',
  '--r',
  'Content-Type: image/png; name="logo.png"',
  'Content-ID: <logo@example.test>',
  'Content-Disposition: inline; filename="logo.png"',
  'Content-Transfer-Encoding: base64',
  '',
  png,
  '--r--',
  '--m',
  'Content-Type: image/png; name="photo.png"',
  'Content-Disposition: attachment; filename="photo.png"',
  'Content-Transfer-Encoding: base64',
  '',
  png,
  '--m--',
  '',
].join('\r\n')

type Structure = Record<string, unknown>
/** A read-only folder; the backfill path only answers BODYSTRUCTURE. */
function folder(options: { source?: string; structures?: Record<number, Structure>; validity?: bigint }) {
  const uids = options.structures ? Object.keys(options.structures).map(Number) : [1]
  return {
    mailbox: { uidValidity: options.validity ?? 7n, exists: uids.length },
    connect: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    close: vi.fn(),
    getMailboxLock: vi.fn(async () => ({ release() {} })),
    search: async () => uids,
    fetch: vi.fn(async function* (request: number[] | string, query: Record<string, boolean>) {
      if (options.structures) {
        for (const uid of String(request).split(',').map(Number)) {
          if (options.structures[uid]) yield { uid, bodyStructure: options.structures[uid] }
        }
        return
      }
      for (const uid of uids) {
        yield {
          uid,
          flags: new Set(),
          internalDate: new Date(),
          size: 100,
          ...(query.source ? { source: Buffer.from(options.source!) } : {}),
        }
      }
    }),
  }
}
type Stored = { filename: string; contentType: string; inline?: boolean }
const attachments = async (subject: string) =>
  JSON.parse(
    (await db()
      .prepare('SELECT attachments FROM messages WHERE subject=?')
      .get<{ attachments: string }>(subject))!.attachments,
  ) as Stored[]
async function insert(path: string, uid: number, subject: string, files: Omit<Stored, 'inline'>[]) {
  const box = (await db().prepare('SELECT id FROM mailboxes WHERE path=?').get<{ id: number }>(path))!.id
  await db()
    .prepare(
      'INSERT INTO messages(mailbox_id,uid,subject,date,attachments,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      box,
      uid,
      subject,
      '2026-11-01T10:00:00Z',
      JSON.stringify(files.map((file, index) => ({ index, size: 10, ...file }))),
      hash(subject),
      'now',
    )
}

beforeEach(() =>
  account.run(async () => {
    network.make.mockReset()
    await db().exec('DELETE FROM mailboxes')
    for (const [path, use] of [
      ['INBOX', null],
      ['Junk', '\\Junk'],
    ] as const) {
      await db()
        .prepare(
          'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,?,?,?,?)',
        )
        .run(await testMailAccountId(), path, path, '7', use)
    }
  }),
)

describe('Inline images at sync', () => {
  it('marks an image that the HTML shows by Content-ID, and keeps a real attachment', () =>
    account.run(async () => {
      await syncMailbox(folder({ source: signedMail }) as unknown as ImapFlow, 'INBOX')
      expect(await attachments('Signed')).toMatchObject([
        { filename: 'logo.png', contentType: 'image/png', inline: true },
        { filename: 'photo.png', contentType: 'image/png', inline: false },
      ])
      // Files lists the photo, not the logo.
      expect((await listMailFiles({ limit: 50, offset: 0 })).files.map(file => file.filename)).toEqual([
        'photo.png',
      ])
    }))

  it.each([
    [{ contentType: 'image/png', cid: '<a@b>', related: true }, false, true],
    [{ contentType: 'image/png', cid: 'A@B' }, '<img src="cid:a@b">', true],
    [{ contentType: 'image/png', cid: 'a@b' }, '<p>no reference</p>', false],
    [{ contentType: 'image/png', related: true }, '<img src="cid:a@b">', false],
    [{ contentType: 'application/pdf', cid: 'a@b', related: true }, '<img src="cid:a@b">', false],
  ] as const)('decides %o with HTML %s as inline %s', (file, html, inline) => {
    expect(syncedInline(file, html)).toBe(inline)
  })
})

const signedStructure = {
  type: 'multipart/mixed',
  childNodes: [
    {
      type: 'multipart/related',
      childNodes: [
        { type: 'text/html' },
        { type: 'image/png', id: '<logo@example.test>', parameters: { name: 'logo.png' } },
      ],
    },
    { type: 'application/pdf', dispositionParameters: { filename: 'report.pdf' } },
  ],
}
describe('Inline image backfill from BODYSTRUCTURE', () => {
  it('reads only BODYSTRUCTURE, read-only, and marks each attachment', () =>
    account.run(async () => {
      await insert('INBOX', 1, 'Signed', [
        { filename: 'report.pdf', contentType: 'application/pdf' },
        { filename: 'logo.png', contentType: 'image/png' },
      ])
      await insert('INBOX', 2, 'Photo', [{ filename: 'photo.jpg', contentType: 'image/jpeg' }])
      await insert('INBOX', 4, 'Gone', [{ filename: 'gone.png', contentType: 'image/png' }])
      await insert('Junk', 3, 'Spam', [{ filename: 'spam.png', contentType: 'image/png' }])
      const client = folder({
        structures: {
          1: signedStructure,
          2: {
            type: 'multipart/mixed',
            childNodes: [{ type: 'text/plain' }, { type: 'image/jpeg', parameters: { name: 'photo.jpg' } }],
          },
        },
      })
      network.make.mockResolvedValue(client)
      expect(await inlineCheckDue()).toBe(true)
      expect(await checkInlineAttachments()).toEqual({ checked: 3 })
      expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX', { readOnly: true })
      expect(client.fetch).toHaveBeenCalledTimes(1)
      expect(client.fetch).toHaveBeenCalledWith('1,2,4', { uid: true, bodyStructure: true }, { uid: true })
      expect(client.logout).toHaveBeenCalledTimes(1)
      expect(await attachments('Signed')).toMatchObject([
        { filename: 'report.pdf', inline: false },
        { filename: 'logo.png', inline: true },
      ])
      expect(await attachments('Photo')).toMatchObject([{ inline: false }])
      expect(await attachments('Gone')).toMatchObject([{ inline: false }])
      // Junk is not processed while it stays in junk.
      expect((await attachments('Spam'))[0]).not.toHaveProperty('inline')
      expect(await inlineCheckDue()).toBe(false)
      await db()
        .prepare(
          "UPDATE messages SET mailbox_id=(SELECT id FROM mailboxes WHERE path='INBOX') WHERE subject='Spam'",
        )
        .run()
      expect(await inlineCheckDue()).toBe(true)
    }))

  it('leaves a folder that the server renumbered for sync to load again', () =>
    account.run(async () => {
      await insert('INBOX', 1, 'Signed', [{ filename: 'logo.png', contentType: 'image/png' }])
      const client = folder({ structures: { 1: signedStructure }, validity: 8n })
      network.make.mockResolvedValue(client)
      expect(await checkInlineAttachments()).toEqual({ checked: 0 })
      expect(client.fetch).not.toHaveBeenCalled()
      expect((await attachments('Signed'))[0]).not.toHaveProperty('inline')
    }))

  it('matches inline parts by type and name, then by type alone', () => {
    const parts = structureInlineParts({
      type: 'multipart/related',
      childNodes: [
        { type: 'text/html' },
        { type: 'IMAGE/PNG', id: '<a>' },
        { type: 'image/gif', id: '<b>', dispositionParameters: { filename: 'b.gif' } },
        { type: 'image/gif', dispositionParameters: { filename: 'no-id.gif' } },
      ],
    })
    expect(parts).toEqual([
      { type: 'image/png', filename: 'attachment' },
      { type: 'image/gif', filename: 'b.gif' },
    ])
    expect(
      markInline(
        [
          { filename: 'no-id.gif', contentType: 'image/gif' },
          { filename: 'b.gif', contentType: 'image/gif' },
          { filename: 'image001.png', contentType: 'image/png' },
        ],
        parts,
      ).map(file => file.inline),
    ).toEqual([false, true, true])
  })
})

describe('Messages with attachments', () => {
  const hasAttachments = async (subject: string) =>
    (await db()
      .prepare('SELECT has_attachments FROM messages WHERE subject=?')
      .get<{ has_attachments: boolean }>(subject))!.has_attachments
  it('counts files only, follows the inline check, and filters the same way', () =>
    account.run(async () => {
      await insert('INBOX', 1, 'Logo only', [{ filename: 'logo.png', contentType: 'image/png' }])
      await insert('INBOX', 2, 'Logo and file', [
        { filename: 'logo.png', contentType: 'image/png' },
        { filename: 'report.pdf', contentType: 'application/pdf' },
      ])
      await insert('INBOX', 3, 'Plain', [])
      // Unchecked images count until the check marks them.
      expect(await hasAttachments('Logo only')).toBe(true)
      network.make.mockResolvedValue(
        folder({
          structures: {
            1: {
              type: 'multipart/related',
              childNodes: [
                { type: 'text/html' },
                { type: 'image/png', id: '<l>', parameters: { name: 'logo.png' } },
              ],
            },
            2: signedStructure,
          },
        }),
      )
      await checkInlineAttachments()
      expect(await hasAttachments('Logo only')).toBe(false)
      expect(await hasAttachments('Logo and file')).toBe(true)
      expect(await hasAttachments('Plain')).toBe(false)
      const subjects = async (hasAttachments: boolean) =>
        (await searchMail({ hasAttachments })).messages.map(row => row.subject).sort()
      expect(await subjects(true)).toEqual(['Logo and file'])
      expect(await subjects(false)).toEqual(['Logo only', 'Plain'])
    }))

  it('counts files only for mail that sync marks', () =>
    account.run(async () => {
      await syncMailbox(
        folder({
          source: signedMail.replace(
            /--m\r\nContent-Type: image\/png; name="photo.png"[\s\S]*?(?=--m--)/,
            '',
          ),
        }) as unknown as ImapFlow,
        'INBOX',
      )
      expect(await attachments('Signed')).toMatchObject([{ filename: 'logo.png', inline: true }])
      expect(await hasAttachments('Signed')).toBe(false)
    }))
})
