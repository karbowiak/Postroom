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
  mailbox: {
    path: 'INBOX',
    uidValidity: 1n,
    permanentFlags: new Set(['\\Seen', '\\Answered', '\\Flagged', '\\Draft', '\\*']),
  },
}
const makeClient = () => client as unknown as ImapFlow
let id: number
beforeEach(() => {
  for (const [name, value] of Object.entries(client)) {
    if (name !== 'mailbox' && typeof value === 'function') vi.mocked(value).mockReset()
  }
  db().exec('DELETE FROM mailboxes; DELETE FROM leases;')
  const mailbox = db()
    .prepare("INSERT INTO mailboxes(path,name,uid_validity) VALUES('INBOX','Inbox','1')")
    .run().lastInsertRowid
  id = Number(
    db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,1,'Fixture','now','hash','now')",
      )
      .run(mailbox).lastInsertRowid,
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
    db()
      .prepare("INSERT INTO mailboxes(path,name) VALUES('Projects','Projects'),('Projects/Sub','Sub')")
      .run()
    await manageMailFolder('rename', 'Projects', 'Renamed', makeClient)
    expect(client.mailboxRename).toHaveBeenCalledWith('Projects', 'Renamed')
    expect(db().prepare('SELECT path FROM mailboxes ORDER BY path').all()).toEqual([
      { path: 'INBOX' },
      { path: 'Renamed' },
      { path: 'Renamed/Sub' },
    ])
  })
  it('does not overwrite existing folders or rename special folders', async () => {
    await expect(manageMailFolder('rename', 'INBOX', 'Other', makeClient)).rejects.toThrow(/Inbox/)
    db().prepare("INSERT INTO mailboxes(path,name,special_use) VALUES('Sent','Sent',?)").run('\\Sent')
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
})
