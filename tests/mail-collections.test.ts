import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { createDraft } from '../server/lib/mail-draft-create'
import { saveDraft, addDraftAttachment } from '../server/lib/mail-compose'
import { queueSend, stopMailWorkers } from '../server/lib/mail-outbox'
import { mailIdentities } from '../server/lib/mail-identity'
import { mailQueue, queueCount } from '../server/lib/mail-queue'
import { roleMailboxIds, mailRoleGroups } from '../server/lib/mail-collections'
import { resolveMailRoles } from '../shared/mail-folders'
import { searchMail } from '../server/lib/search'
import { listTags, changeTags, bundleCounts } from '../server/lib/tags'
const alice = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'collections-alice@example.test',
  password: 'fixture',
})
const bob = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'collections-bob@example.test',
  password: 'fixture',
})
const own = alice.run
async function add(path: string, uid: number, subject: string, messageId = `<${path}-${uid}@example.test>`) {
  const box = (
    (await db().prepare('SELECT id FROM mailboxes WHERE path=?').get(path)) as {
      id: number
    }
  ).id
  return Number(
    (
      await db()
        .prepare(
          "INSERT INTO messages(mailbox_id,uid,message_id,subject,recipients,snippet,text,date,flags,content_hash,indexed_at) VALUES(?,?,?,?,?,'Preview','Message body','2026-10-31T09:00:00Z',?,?,'now')",
        )
        .run(box, uid, messageId, subject, 'person@example.test', JSON.stringify(['\\Seen']), hash(subject))
    ).lastInsertRowid,
  )
}
beforeEach(async () => {
  for (const account of [alice, bob]) {
    await withAccount(account.id, async () => {
      await db().exec('DELETE FROM mailboxes;DELETE FROM mail_drafts;')
      for (const [path, role] of [
        ['INBOX', '\\Inbox'],
        ['Sent', null],
        ['Sent Items', '\\Sent'],
        ['Drafts', '\\Drafts'],
        ['Outbox', null],
        ['Archive', '\\Archive'],
      ] as const) {
        await db()
          .prepare(
            'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,?,?,?,?)',
          )
          .run(await testMailAccountId(), path, path, '1', role)
      }
    })
  }
})
afterEach(stopMailWorkers)
afterAll(async () => {
  for (const account of [alice, bob]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})
describe('Standard mailbox collections', () => {
  it('resolves selections in batches, preserving duplicates and rejecting missing or foreign mail', async () =>
    own(async () => {
      const first = await add('INBOX', 1, 'First')
      const second = await add('INBOX', 2, 'Second')
      const selection = [first, second]
      for (let uid = 3; uid <= 16; uid++) selection.push(await add('INBOX', uid, 'Selection ' + uid))
      const prepare = vi.spyOn(db(), 'prepare')
      try {
        const identities = await mailIdentities([second, first, second])
        expect(identities[0]).toBe(identities[2])
        expect(identities[0]).not.toBe(identities[1])
        expect(prepare.mock.calls.length).toBeLessThanOrEqual(2)
        prepare.mockClear()
        expect(await mailIdentities(selection)).toHaveLength(selection.length)
        expect(prepare.mock.calls.length).toBeLessThanOrEqual(2)
        await expect(mailIdentities([first, Number.MAX_SAFE_INTEGER])).rejects.toMatchObject({
          statusCode: 404,
        })
        await expect(withAccount(bob.id, () => mailIdentities([first]))).rejects.toMatchObject({
          statusCode: 404,
        })
      } finally {
        prepare.mockRestore()
      }
    }))

  it('loads selected draft attachments in batches and keeps each draft and attachment order separate', async () =>
    own(async () => {
      for (let i = 0; i < 12; i++) {
        const draft = await createDraft()
        const first = await addDraftAttachment(draft.id, `first-${i}.txt`, 'text/plain', Buffer.from('first'))
        const second = await addDraftAttachment(
          draft.id,
          `second-${i}.txt`,
          'text/plain',
          Buffer.from('second'),
        )
        await addDraftAttachment(draft.id, 'unselected.txt', 'text/plain', Buffer.from('unselected'))
        await saveDraft({
          id: draft.id,
          revision: draft.revision,
          to: [],
          cc: [],
          bcc: [],
          subject: '',
          text: '',
          references: [],
          attachmentIds: [second.id, first.id],
        })
      }
      const prepare = vi.spyOn(db(), 'prepare')
      try {
        const page = await mailQueue('drafts')
        expect(page.messages).toHaveLength(12)
        for (const row of page.messages) {
          expect(row.attachments.map(file => file.filename)).toEqual([
            expect.stringMatching(/^second-/),
            expect.stringMatching(/^first-/),
          ])
          expect(row.attachments[0]!.filename.slice(7)).toBe(row.attachments[1]!.filename.slice(6))
        }
        expect(prepare.mock.calls.length).toBeLessThanOrEqual(6)
      } finally {
        prepare.mockRestore()
      }
    }))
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
  it('searches both indexed sent folders and returns no mail for a missing role', async () =>
    await own(async () => {
      await add('Sent', 1, 'Old sent folder')
      await add('Sent Items', 1, 'Canonical sent folder')
      await add('INBOX', 1, 'Private incoming')
      const rows = await searchMail({ mailboxIds: await roleMailboxIds('sent') })
      expect(rows.total).toBe(2)
      expect(rows.messages.map(row => row.subject).sort()).toEqual([
        'Canonical sent folder',
        'Old sent folder',
      ])
      expect((await searchMail({ mailboxIds: await roleMailboxIds('junk') })).total).toBe(0)
      expect((await mailRoleGroups()).find(group => group.role === 'sent')?.path).toBe('Sent Items')
    }))
  it('combines local and server drafts while hiding an uploaded copy of the same draft', async () =>
    await own(async () => {
      const draft = await createDraft()
      await add('Drafts', 1, 'Uploaded local copy', draft.messageId)
      const remote = await add('Drafts', 2, 'Draft from another mail client')
      const rows = await mailQueue('drafts')
      expect(rows.total).toBe(2)
      expect(await queueCount('drafts')).toBe(2)
      expect(rows.messages.map(row => row.id).sort()).toEqual([`draft:${draft.id}`, `mail:${remote}`].sort())
      expect(await withAccount(bob.id, async () => (await mailQueue('drafts')).total)).toBe(0)
    }))
  it('keeps pending, uncertain and unfiled messages in Outbox and moves cancelled drafts back', async () =>
    await own(async () => {
      const draft = await createDraft()
      const saved = await saveDraft({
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
      await queueSend(draft.id, saved.revision)
      expect((await mailQueue('outbox')).messages[0]?.state).toBe('queued')
      expect((await mailQueue('drafts')).total).toBe(0)
      for (const state of ['uncertain', 'sent-unfiled']) {
        await db().prepare('UPDATE mail_drafts SET state=? WHERE id=?').run(state, draft.id)
        expect((await mailQueue('outbox')).total).toBe(1)
      }
      await db().prepare("UPDATE mail_drafts SET state='sent' WHERE id=?").run(draft.id)
      expect((await mailQueue('outbox')).total).toBe(0)
    }))
  it('limits a bundle filter in Drafts to accepted tags on server drafts', async () =>
    await own(async () => {
      const local = await createDraft()
      const tagged = await add('Drafts', 1, 'Tagged draft')
      await add('Drafts', 2, 'Untagged draft')
      const uploaded = await add('Drafts', 3, 'Uploaded local draft', local.messageId)
      const elsewhere = await add('INBOX', 1, 'Tagged elsewhere')
      const tag = (await listTags())[0]!
      await changeTags({ messageIds: [tagged, elsewhere, uploaded], tagId: tag.id, action: 'apply' })
      const filtered = await mailQueue('drafts', 0, 50, '', tag.id)
      expect(filtered.total).toBe(1)
      expect(filtered.messages[0]?.id).toBe(`mail:${tagged}`)
      expect((await mailQueue('drafts')).total).toBe(3)
      expect(
        (await bundleCounts({ mailboxIds: await roleMailboxIds('drafts'), excludeDraftCopies: true })).find(
          row => row.id === tag.id,
        )?.count,
      ).toBe(1)
    }))
  it('paginates and escapes filter text rather than treating it as SQL or a wildcard', async () =>
    await own(async () => {
      await add('Drafts', 1, '100% complete')
      await add('Drafts', 2, 'Ordinary message')
      expect((await mailQueue('drafts', 0, 1)).nextOffset).toBe(1)
      expect((await mailQueue('drafts', 1, 1)).messages).toHaveLength(1)
      expect((await mailQueue('drafts', 0, 50, '%')).messages.map(row => row.subject)).toEqual([
        '100% complete',
      ])
      expect((await mailQueue('drafts', 0, 50, "' OR 1=1 --")).total).toBe(0)
    }))
  it('saves an unfinished recipient but requires a complete address before sending', async () =>
    await own(async () => {
      const draft = await createDraft()
      const saved = await saveDraft({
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
      await expect(async () => await queueSend(draft.id, saved.revision)).rejects.toThrow(
        'Complete each recipient',
      )
    }))
})
