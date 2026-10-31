import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerAccount, authDb } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { createDraft, saveDraft, queueSend, stopMailWorkers } from '../server/lib/mail-compose'
import { mailQueue, queueCount } from '../server/lib/mail-queue'
import { rolePaths, mailRoleGroups } from '../server/lib/mail-collections'
import { resolveMailRoles } from '../shared/mail-folders'
import { searchMail } from '../server/lib/search'
import { listTags, changeTags, bundleCounts } from '../server/lib/tags'
const alice = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'collections-alice@example.test',
  password: 'fixture',
})
const bob = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'collections-bob@example.test',
  password: 'fixture',
})
const own = <T>(fn: () => T) => withAccount(alice.id, fn)
function add(path: string, uid: number, subject: string, messageId = `<${path}-${uid}@example.test>`) {
  const box = (db().prepare('SELECT id FROM mailboxes WHERE path=?').get(path) as { id: number }).id
  return Number(
    db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,message_id,subject,recipients,snippet,text,date,flags,content_hash,indexed_at) VALUES(?,?,?,?,?,'Preview','Message body','2026-10-31T09:00:00Z',?,?,'now')",
      )
      .run(box, uid, messageId, subject, 'person@example.test', JSON.stringify(['\\Seen']), hash(subject))
      .lastInsertRowid,
  )
}
beforeEach(() => {
  for (const account of [alice, bob]) {
    withAccount(account.id, () => {
      db().exec('DELETE FROM mailboxes;DELETE FROM mail_drafts;')
      for (const [path, role] of [
        ['INBOX', '\\Inbox'],
        ['Sent', null],
        ['Sent Items', '\\Sent'],
        ['Drafts', '\\Drafts'],
        ['Outbox', null],
        ['Archive', '\\Archive'],
      ] as const) {
        db()
          .prepare('INSERT INTO mailboxes(path,name,uid_validity,special_use) VALUES(?,?,?,?)')
          .run(path, path, '1', role)
      }
    })
  }
})
afterEach(stopMailWorkers)
afterAll(() => {
  for (const account of [alice, bob]) {
    withAccount(account.id, () => db().close())
    authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})
describe('Standard mailbox collections', () => {
  it('recognizes SPECIAL-USE folders and combines aliases without collecting unrelated nested folders', () => {
    const roles = resolveMailRoles([
      { path: 'Sent', name: 'Sent', indexed: 2 },
      { path: 'Sent Items', name: 'Sent Items', special_use: '\\Sent', indexed: 3 },
      { path: 'Work/Sent', name: 'Sent', indexed: 5 },
      { path: 'Deleted Items', name: 'Deleted Items', special_use: '\\Trash' },
    ])
    expect(roles.find(role => role.role === 'sent')).toMatchObject({
      path: 'Sent Items',
      paths: ['Sent', 'Sent Items'],
      count: 5,
    })
    expect(roles.find(role => role.role === 'trash')?.path).toBe('Deleted Items')
  })
  it('respects configured destinations while keeping other known sent folders in the collection', () => {
    expect(
      resolveMailRoles(
        [
          { path: 'Sent Items', name: 'Sent Items', special_use: '\\Sent' },
          { path: 'Saved correspondence', name: 'Saved correspondence' },
        ],
        { sent: 'Saved correspondence' },
      ).find(role => role.role === 'sent'),
    ).toMatchObject({ path: 'Saved correspondence', paths: ['Sent Items', 'Saved correspondence'] })
  })
  it('searches both sent folders from SQLite and returns no mail for a missing role', () =>
    own(async () => {
      add('Sent', 1, 'Old sent folder')
      add('Sent Items', 1, 'Canonical sent folder')
      add('INBOX', 1, 'Private incoming')
      const rows = await searchMail({ folders: rolePaths('sent') })
      expect(rows.total).toBe(2)
      expect(rows.messages.map(row => row.subject).sort()).toEqual([
        'Canonical sent folder',
        'Old sent folder',
      ])
      expect((await searchMail({ folders: rolePaths('junk') })).total).toBe(0)
      expect(mailRoleGroups().find(group => group.role === 'sent')?.path).toBe('Sent Items')
    }))
  it('combines local and server drafts while hiding an uploaded copy of the same draft', () =>
    own(async () => {
      const draft = await createDraft()
      add('Drafts', 1, 'Uploaded local copy', draft.messageId)
      const remote = add('Drafts', 2, 'Draft from another mail client')
      const rows = mailQueue('drafts')
      expect(rows.total).toBe(2)
      expect(queueCount('drafts')).toBe(2)
      expect(rows.messages.map(row => row.id).sort()).toEqual([`draft:${draft.id}`, `mail:${remote}`].sort())
      expect(withAccount(bob.id, () => mailQueue('drafts').total)).toBe(0)
    }))
  it('keeps pending, uncertain and unfiled messages in Outbox and moves cancelled drafts back', () =>
    own(async () => {
      const draft = await createDraft()
      const saved = saveDraft({
        id: draft.id,
        revision: draft.revision,
        to: ['person@example.test'],
        cc: [],
        bcc: [],
        subject: 'Outgoing fixture',
        text: 'Fixture',
        attachmentIds: [],
        references: [],
      })
      queueSend(draft.id, saved.revision)
      expect(mailQueue('outbox').messages[0]?.state).toBe('queued')
      expect(mailQueue('drafts').total).toBe(0)
      for (const state of ['uncertain', 'sent-unfiled']) {
        db().prepare('UPDATE mail_drafts SET state=? WHERE id=?').run(state, draft.id)
        expect(mailQueue('outbox').total).toBe(1)
      }
      db().prepare("UPDATE mail_drafts SET state='sent' WHERE id=?").run(draft.id)
      expect(mailQueue('outbox').total).toBe(0)
    }))
  it('limits a bundle filter in Drafts to accepted tags on server drafts', () =>
    own(async () => {
      const local = await createDraft()
      const tagged = add('Drafts', 1, 'Tagged draft')
      add('Drafts', 2, 'Untagged draft')
      const uploaded = add('Drafts', 3, 'Uploaded local draft', local.messageId)
      const elsewhere = add('INBOX', 1, 'Tagged elsewhere')
      const tag = listTags()[0]!
      changeTags({ messageIds: [tagged, elsewhere, uploaded], tagId: tag.id, action: 'apply' })
      const filtered = mailQueue('drafts', 0, 50, '', tag.id)
      expect(filtered.total).toBe(1)
      expect(filtered.messages[0]?.id).toBe(`mail:${tagged}`)
      expect(mailQueue('drafts').total).toBe(3)
      expect(
        bundleCounts({ folders: rolePaths('drafts'), excludeDraftCopies: true }).find(
          row => row.id === tag.id,
        )?.count,
      ).toBe(1)
    }))
  it('paginates and escapes filter text rather than treating it as SQL or a wildcard', () =>
    own(() => {
      add('Drafts', 1, '100% complete')
      add('Drafts', 2, 'Ordinary message')
      expect(mailQueue('drafts', 0, 1).nextOffset).toBe(1)
      expect(mailQueue('drafts', 1, 1).messages).toHaveLength(1)
      expect(mailQueue('drafts', 0, 50, '%').messages.map(row => row.subject)).toEqual(['100% complete'])
      expect(mailQueue('drafts', 0, 50, "' OR 1=1 --").total).toBe(0)
    }))
  it('saves an unfinished recipient but requires a complete address before sending', () =>
    own(async () => {
      const draft = await createDraft()
      const saved = saveDraft({
        id: draft.id,
        revision: draft.revision,
        to: ['alex@'],
        cc: [],
        bcc: [],
        subject: 'Unfinished',
        text: 'Writing',
        attachmentIds: [],
        references: [],
      })
      expect(saved.to).toEqual(['alex@'])
      expect(() => queueSend(draft.id, saved.revision)).toThrow('Complete each recipient')
    }))
})
