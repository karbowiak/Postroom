import { testMailAccountId } from './helpers/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { db } from '../server/lib/db'
import { changeMailFlags, manageMailFolder, validUserFlag } from '../server/lib/mcp-imap'
const client = {
  connect: vi.fn(),
  logout: vi.fn(),
  close: vi.fn(),
  getMailboxLock: vi.fn(),
  fetchOne: vi.fn(),
  messageFlagsAdd: vi.fn(),
  messageFlagsRemove: vi.fn(),
  list: vi.fn(),
  mailboxCreate: vi.fn(),
  mailboxRename: vi.fn(),
  mailboxDelete: vi.fn(),
  status: vi.fn(),
  messageMove: vi.fn(),
  mailbox: {
    path: 'INBOX',
    uidValidity: 1n,
    permanentFlags: new Set(['\\Seen', '\\Answered', '\\Flagged', '\\Draft', '\\*']),
  },
}
const makeClient = async () => client as unknown as ImapFlow
let id: number
beforeEach(async () => {
  for (const [name, value] of Object.entries(client)) {
    if (name !== 'mailbox' && typeof value === 'function') vi.mocked(value).mockReset()
  }
  await db().exec('DELETE FROM mailboxes; DELETE FROM leases;')
  const mailbox = (
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'INBOX','Inbox','1')")
      .run(await testMailAccountId())
  ).lastInsertRowid
  id = Number(
    (
      await db()
        .prepare(
          "INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,1,'Fixture','now','hash','now')",
        )
        .run(mailbox)
    ).lastInsertRowid,
  )
  client.connect.mockResolvedValue(undefined)
  client.logout.mockResolvedValue(undefined)
  client.getMailboxLock.mockResolvedValue({ release: vi.fn() })
  client.fetchOne.mockResolvedValue({ flags: new Set(['\\Seen']) })
  client.messageFlagsAdd.mockResolvedValue(true)
  client.messageFlagsRemove.mockResolvedValue(true)
  client.mailbox.uidValidity = 1n
  client.list.mockResolvedValue([{ path: 'Projects', delimiter: '/' }])
  client.mailboxCreate.mockResolvedValue({ path: 'New' })
  client.mailboxRename.mockResolvedValue({ path: 'Projects', newPath: 'Renamed' })
  client.mailboxDelete.mockResolvedValue({ path: 'Projects' })
  client.status.mockResolvedValue({ messages: 0 })
  client.messageMove.mockResolvedValue({ uidMap: new Map() })
})
describe('MCP mail flags and folders', () => {
  it('rejects deletion/recent flags, managed label keywords and invalid atoms', () => {
    for (const flag of [
      '\\Deleted',
      '\\Recent',
      'Postroom-Work-1',
      'bad flag',
      'bad\nflag',
      'bad' + String.fromCharCode(0),
    ]) {
      expect(validUserFlag(flag), flag).toBe(false)
    }
    for (const flag of ['\\Seen', '\\Answered', '$Forwarded', 'Project-X']) {
      expect(validUserFlag(flag), flag).toBe(true)
    }
  })
  it('changes explicit flags with UID commands and refreshes cached flags', async () => {
    const result = await changeMailFlags([id, id], ['\\Answered', 'Project-X'], true, makeClient)
    expect(result.failures).toEqual([])
    expect(result.changes).toHaveLength(1)
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(1, ['\\Answered', 'Project-X'], { uid: true })
    expect(result.changes[0]!.flags).toContain('Project-X')
    expect(result.changes[0]!.flags).toContain('\\Seen')
  })
  it('reports per-message failures and never writes through UIDVALIDITY changes', async () => {
    client.mailbox.uidValidity = 2n
    const result = await changeMailFlags([id, 999999], ['\\Answered'], true, makeClient)
    expect(result.failures).toHaveLength(2)
    expect(client.messageFlagsAdd).not.toHaveBeenCalled()
  })
  it('renames cached descendants after the server confirms a rename', async () => {
    const owner = await testMailAccountId()
    await db()
      .prepare(
        "INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'Projects','Projects'),(?,'Projects/Sub','Sub')",
      )
      .run(owner, owner)
    await manageMailFolder('rename', 'Projects', 'Renamed', makeClient)
    expect(client.mailboxRename).toHaveBeenCalledWith('Projects', 'Renamed')
    expect(await db().prepare('SELECT path FROM mailboxes ORDER BY path').all()).toEqual([
      { path: 'INBOX' },
      { path: 'Renamed' },
      { path: 'Renamed/Sub' },
    ])
  })
  it('does not overwrite existing folders or rename special folders', async () => {
    await expect(manageMailFolder('rename', 'INBOX', 'Other', makeClient)).rejects.toThrow(/Inbox/)
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name,special_use) VALUES(?,'Sent','Sent',?)")
      .run(await testMailAccountId(), '\\Sent')
    await expect(manageMailFolder('rename', 'Sent', 'Other', makeClient)).rejects.toThrow(/special/)
    client.list.mockResolvedValue([
      { path: 'Projects', delimiter: '/' },
      { path: 'Exists', delimiter: '/' },
    ])
    await expect(manageMailFolder('rename', 'Projects', 'Exists', makeClient)).rejects.toThrow(
      /already exists/,
    )
    expect(client.mailboxRename).not.toHaveBeenCalled()
  })
  it('names created subfolders by their last segment', async () => {
    client.list.mockResolvedValue([{ path: 'Projects', delimiter: '.' }])
    await manageMailFolder('create', 'Projects.Clients', undefined, makeClient)
    expect(client.mailboxCreate).toHaveBeenCalledWith('Projects.Clients')
    expect(
      await db().prepare("SELECT name,delimiter FROM mailboxes WHERE path='Projects.Clients'").get(),
    ).toEqual({ name: 'Clients', delimiter: '.' })
  })
  it('moves mail to Trash and deletes subfolders before their parent', async () => {
    const owner = await testMailAccountId()
    await db()
      .prepare(
        "INSERT INTO mailboxes(mail_account_id,path,name,special_use) VALUES(?,'Trash','Trash','\\Trash'),(?,'Projects','Projects',NULL),(?,'Projects/Sub','Sub',NULL)",
      )
      .run(owner, owner, owner)
    client.list.mockResolvedValue([
      { path: 'Trash', delimiter: '/', specialUse: '\\Trash' },
      { path: 'Projects', delimiter: '/' },
      { path: 'Projects/Sub', delimiter: '/' },
    ])
    client.status.mockImplementation(async (path: string) => ({ messages: path === 'Projects/Sub' ? 4 : 0 }))
    const result = await manageMailFolder('delete', 'Projects', undefined, makeClient)
    expect(client.getMailboxLock).toHaveBeenCalledWith('Projects/Sub', { readOnly: false })
    expect(client.messageMove).toHaveBeenCalledWith('1:*', 'Trash')
    expect(client.mailboxDelete.mock.calls.map(call => call[0])).toEqual(['Projects/Sub', 'Projects'])
    expect(result).toMatchObject({ deleted: 2, moved: 4 })
    expect(await db().prepare('SELECT path FROM mailboxes ORDER BY path').all()).toEqual([
      { path: 'INBOX' },
      { path: 'Trash' },
    ])
  })
  it('refuses to delete Inbox or special folders', async () => {
    await expect(manageMailFolder('delete', 'INBOX', undefined, makeClient)).rejects.toThrow(/Inbox/)
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name,special_use) VALUES(?,'Sent','Sent',?)")
      .run(await testMailAccountId(), '\\Sent')
    await expect(manageMailFolder('delete', 'Sent', undefined, makeClient)).rejects.toThrow(/special/)
    expect(client.mailboxDelete).not.toHaveBeenCalled()
  })
})
