import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { listMailFiles, type MailFileQuery } from '../server/lib/mail-files'
import { createMailAccount } from '../server/lib/mail-accounts'
import { mailFileKind } from '../shared/mail-files'
import { createTestAccount, testMailAccountId } from './helpers/accounts'

const alice = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'files-alice@example.test',
  password: 'fixture',
})
const bob = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'files-bob@example.test',
  password: 'fixture',
})
afterAll(async () => {
  for (const account of [alice, bob]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})

type File = { filename: string; contentType: string; size: number; index?: number; inline?: boolean }
let uid = 0
async function box(path: string, mailAccountId?: number) {
  return Number(
    (await db()
      .prepare('SELECT id FROM mailboxes WHERE path=? AND mail_account_id=?')
      .get<{ id: number }>(path, mailAccountId ?? (await testMailAccountId())))!.id,
  )
}
async function add(
  path: string,
  files: File[],
  options: {
    subject?: string
    sender?: string
    recipients?: string
    text?: string
    date?: string
    flags?: string[]
    mailAccountId?: number
  } = {},
) {
  uid++
  return Number(
    (
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,subject,sender,recipients,text,date,flags,attachments,content_hash,indexed_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,now())`,
        )
        .run(
          await box(path, options.mailAccountId),
          uid,
          options.subject ?? `Subject ${uid}`,
          options.sender ?? 'Ada <ada@example.test>',
          options.recipients ?? 'files-alice@example.test',
          options.text ?? '',
          options.date ?? '2026-11-15T10:00:00Z',
          JSON.stringify(options.flags ?? []),
          JSON.stringify(files.map((file, index) => ({ index, ...file }))),
          hash(String(uid)),
        )
    ).lastInsertRowid,
  )
}
const pdf = (filename = 'invoice.pdf', size = 2000): File => ({
  filename,
  contentType: 'application/pdf',
  size,
})
const list = (input: Partial<MailFileQuery> = {}) => listMailFiles({ limit: 50, offset: 0, ...input })
const names = async (input: Partial<MailFileQuery> = {}) =>
  (await list(input)).files.map(file => file.filename)

beforeEach(async () => {
  for (const account of [alice, bob]) {
    await withAccount(account.id, async () => {
      await db().exec('DELETE FROM mailboxes')
      for (const [path, use] of [
        ['INBOX', null],
        ['Sent', '\\Sent'],
        ['Junk', '\\Junk'],
        ['Junk/Old', null],
        ['Trash', '\\Trash'],
        ['Archive', '\\Archive'],
        ['Drafts', '\\Drafts'],
        ['Projects', null],
      ] as const) {
        await db()
          .prepare(
            'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,?,?,?,?)',
          )
          .run(await testMailAccountId(), path, path, '1', use)
      }
    })
  }
})

describe('Files library', () => {
  it('lists attachment metadata with the message, folder and direction', () =>
    alice.run(async () => {
      const id = await add('INBOX', [pdf(), { filename: 'photo.JPG', contentType: 'image/jpeg', size: 10 }])
      await add('Sent', [{ filename: 'notes.docx', contentType: 'application/octet-stream', size: 5 }])
      await add('INBOX', [])
      const result = await list()
      expect(result.total).toBe(3)
      expect(result.files.find(file => file.filename === 'photo.JPG')).toMatchObject({
        messageId: id,
        index: 1,
        kind: 'image',
        contentType: 'image/jpeg',
        size: 10,
        subject: expect.stringMatching(/^Subject/),
        sender: 'Ada <ada@example.test>',
        folder: 'INBOX',
        mailAccountId: await testMailAccountId(),
        sent: false,
        date: '2026-11-15T10:00:00.000Z',
      })
      expect(result.files.find(file => file.filename === 'notes.docx')).toMatchObject({
        kind: 'document',
        sent: true,
      })
    }))

  it('falls back to the position when stored metadata has no index', () =>
    alice.run(async () => {
      const id = await add('INBOX', [])
      await db()
        .prepare('UPDATE messages SET attachments=? WHERE id=?')
        .run(
          JSON.stringify([{ filename: 'a.txt', contentType: 'text/plain', size: 1 }, { filename: 'b.txt' }]),
          id,
        )
      expect((await list({ sort: 'name' })).files).toMatchObject([
        { filename: 'a.txt', index: 0 },
        { filename: 'b.txt', index: 1, size: 0, contentType: 'application/octet-stream' },
      ])
    }))

  it('never lists junk, and follows a message out of and into Junk and Trash', () =>
    alice.run(async () => {
      const junk = await add('Junk', [pdf('junk.pdf')])
      await add('Junk/Old', [pdf('old-junk.pdf')])
      await add('INBOX', [pdf('flagged.pdf')], { flags: ['$Junk'] })
      await add('Drafts', [pdf('draft.pdf')])
      const kept = await add('INBOX', [pdf('kept.pdf')])
      expect(await names()).toEqual(['kept.pdf'])
      expect(await names({ folder: 'other' })).toEqual([])

      await db()
        .prepare('UPDATE messages SET mailbox_id=? WHERE id=?')
        .run(await box('INBOX'), junk)
      expect((await names()).sort()).toEqual(['junk.pdf', 'kept.pdf'])

      await db()
        .prepare('UPDATE messages SET mailbox_id=? WHERE id=?')
        .run(await box('Junk'), kept)
      expect(await names()).toEqual(['junk.pdf'])

      await db()
        .prepare('UPDATE messages SET mailbox_id=? WHERE id=?')
        .run(await box('Trash'), junk)
      expect(await names()).toEqual([])
      expect(await names({ folder: 'trash' })).toEqual(['junk.pdf'])
    }))

  it('filters by kind, name, person, dates, folder, direction and mail account', () =>
    alice.run(async () => {
      const second = await createMailAccount({
        label: 'Work',
        email: 'work@example.test',
        host: 'mail.example.test',
        port: 993,
        security: 'tls',
        user: 'work@example.test',
        password: 'fixture',
      })
      await db()
        .prepare(
          "INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'INBOX','INBOX','1')",
        )
        .run(second.id)
      await add('INBOX', [pdf('Quarterly_report.pdf')], { date: '2026-10-01T23:30:00Z' })
      await add('INBOX', [{ filename: 'figures.xlsx', contentType: 'application/vnd.ms-excel', size: 1 }], {
        sender: 'Grace <grace@example.test>',
        date: '2026-10-02T00:00:00Z',
      })
      await add('Archive', [{ filename: 'bundle.zip', contentType: 'application/zip', size: 1 }])
      await add('Projects', [{ filename: 'plan.ics', contentType: 'text/calendar', size: 1 }])
      await add('Sent', [pdf('reply.pdf')], {
        sender: 'files-alice@example.test',
        recipients: 'grace@example.test',
      })
      await add('INBOX', [pdf('work.pdf')], { mailAccountId: second.id })

      expect((await names({ kind: 'pdf' })).sort()).toEqual(['Quarterly_report.pdf', 'reply.pdf', 'work.pdf'])
      expect(await names({ kind: 'spreadsheet' })).toEqual(['figures.xlsx'])
      expect(await names({ kind: 'archive' })).toEqual(['bundle.zip'])
      expect(await names({ kind: 'other' })).toEqual(['plan.ics'])
      expect(await names({ query: 'report' })).toEqual(['Quarterly_report.pdf'])
      // LIKE wildcards in the name search match literally.
      expect(await names({ query: '_' })).toEqual(['Quarterly_report.pdf'])
      expect(await names({ query: '%' })).toEqual([])
      expect((await names({ person: 'grace' })).sort()).toEqual(['figures.xlsx', 'reply.pdf'])
      expect(await names({ after: '2026-10-01', before: '2026-10-01' })).toEqual(['Quarterly_report.pdf'])
      expect(await names({ after: '2026-10-02', before: '2026-10-02' })).toEqual(['figures.xlsx'])
      expect(await names({ folder: 'archive' })).toEqual(['bundle.zip'])
      expect(await names({ folder: 'other' })).toEqual(['plan.ics'])
      expect((await names({ folder: 'inbox' })).sort()).toEqual([
        'Quarterly_report.pdf',
        'figures.xlsx',
        'work.pdf',
      ])
      expect(await names({ direction: 'sent' })).toEqual(['reply.pdf'])
      expect(await names({ direction: 'received' })).not.toContain('reply.pdf')
      expect(await names({ mailAccountId: second.id })).toEqual(['work.pdf'])
    }))

  it('sorts by date, name and size, and pages with a total', () =>
    alice.run(async () => {
      await add('INBOX', [pdf('b.pdf', 30)], { date: '2026-01-01T00:00:00Z' })
      await add('INBOX', [pdf('a.pdf', 10)], { date: '2026-03-01T00:00:00Z' })
      await add('INBOX', [pdf('C.pdf', 20)], { date: '2026-02-01T00:00:00Z' })
      expect(await names()).toEqual(['a.pdf', 'C.pdf', 'b.pdf'])
      expect(await names({ order: 'asc' })).toEqual(['b.pdf', 'C.pdf', 'a.pdf'])
      expect(await names({ sort: 'name' })).toEqual(['a.pdf', 'b.pdf', 'C.pdf'])
      expect(await names({ sort: 'size' })).toEqual(['b.pdf', 'C.pdf', 'a.pdf'])
      expect(await names({ sort: 'size', order: 'asc' })).toEqual(['a.pdf', 'C.pdf', 'b.pdf'])
      const page = await list({ limit: 2, offset: 2 })
      expect(page).toMatchObject({ total: 3, offset: 2, limit: 2 })
      expect(page.files.map(file => file.filename)).toEqual(['b.pdf'])
    }))

  it('finds files by name or by keyword in the message', () =>
    alice.run(async () => {
      await add('INBOX', [pdf('anthrop.pdf'), pdf('unrelated.pdf')])
      await add(
        'INBOX',
        [
          pdf('body-first.pdf', 5000),
          pdf('body-second.pdf'),
          { filename: 'body-notes.txt', contentType: 'text/plain', size: 100 },
          { filename: 'logo.png', contentType: 'image/png', size: 10, inline: true },
        ],
        { text: 'Today we evaluated Anthropic models.' },
      )
      await add('INBOX', [pdf('subject.pdf')], { subject: 'Anthropic meeting' })
      await add('INBOX', [pdf('sender.pdf')], { sender: 'Anthropic <updates@example.test>' })
      await add('INBOX', [pdf('recipient.pdf')], { recipients: 'Anthropic <sales@example.test>' })
      await add('INBOX', [], { text: 'Anthropic without files' })
      await add('Junk', [pdf('junk.pdf')], { text: 'Anthropic junk' })
      await add('INBOX', [pdf('junk-flag.pdf')], { text: 'Anthropic junk', flags: ['$Junk'] })
      await add('Trash', [pdf('trash.pdf')], { text: 'Anthropic trash' })

      expect(await names({ query: 'anthrop', sort: 'name' })).toEqual([
        'anthrop.pdf',
        'body-first.pdf',
        'body-notes.txt',
        'body-second.pdf',
        'recipient.pdf',
        'sender.pdf',
        'subject.pdf',
      ])
      expect(await names({ query: 'ánthrop, mod', kind: 'pdf', sort: 'size' })).toEqual([
        'body-first.pdf',
        'body-second.pdf',
      ])
      expect(await names({ query: 'anthropic', folder: 'trash' })).toEqual(['trash.pdf'])
      expect(await list({ query: 'unmatched' })).toMatchObject({ files: [], total: 0 })

      const page = await list({ query: 'anthrop', sort: 'name', limit: 2, offset: 2 })
      expect(page.total).toBe(7)
      expect(page.files.map(file => file.filename)).toEqual(['body-notes.txt', 'body-second.pdf'])
      expect(await list({ query: 'anthrop', offset: 7 })).toMatchObject({ files: [], total: 7 })
    }))

  it('shows each user only their own files', async () => {
    await alice.run(() => add('INBOX', [pdf('alice.pdf')], { text: 'shared query' }))
    await bob.run(() => add('INBOX', [pdf('bob.pdf')], { text: 'shared query' }))
    expect(await alice.run(() => names({ query: 'shared' }))).toEqual(['alice.pdf'])
    expect(await bob.run(() => names({ query: 'shared' }))).toEqual(['bob.pdf'])
    // Row-level security hides the other user's rows even from a filter on their mail account.
    const aliceAccount = await alice.run(() => testMailAccountId())
    expect(await bob.run(() => names({ mailAccountId: aliceAccount }))).toEqual([])
  })
})

describe('File kinds', () => {
  it.each([
    ['application/pdf', 'x.bin', 'pdf'],
    ['application/octet-stream', 'scan.PDF', 'pdf'],
    ['image/heic', 'IMG_1.HEIC', 'image'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a', 'document'],
    ['text/csv', 'a', 'spreadsheet'],
    ['application/x-7z-compressed', 'a', 'archive'],
    ['text/calendar', 'invite.ics', 'other'],
  ] as const)('classifies %s %s as %s', (type, name, kind) => {
    expect(mailFileKind(type, name)).toBe(kind)
  })
})
