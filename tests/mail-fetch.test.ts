import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db, hash } from '../server/lib/db'
import { mailSource } from '../server/lib/mail-fetch'
import { renderMail } from '../server/lib/mail-render/cache'

const network = vi.hoisted(() => ({ make: vi.fn() }))
vi.mock('../server/lib/mail', () => ({ imapClient: network.make }))
let id: number
function client() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    mailbox: { uidValidity: 1n },
    release: vi.fn(),
    getMailboxLock: vi.fn(),
    fetchOne: vi.fn().mockResolvedValue({
      source: Buffer.from('From: sender@example.test\r\nContent-Type: text/html\r\n\r\n<p>Fixture</p>'),
    }),
  }
}
let imap: ReturnType<typeof client>
beforeEach(async () => {
  await db().prepare('DELETE FROM mailboxes').run()
  const box = await db()
    .prepare("INSERT INTO mailboxes(path,name,uid_validity) VALUES('INBOX','Inbox','1')")
    .run()
  id = (
    await db()
      .prepare(
        'INSERT INTO messages(mailbox_id,uid,date,size,content_hash,indexed_at) VALUES(?,1,now(),100,?,now())',
      )
      .run(box.lastInsertRowid, hash('fixture'))
  ).lastInsertRowid
  imap = client()
  imap.getMailboxLock.mockResolvedValue({ release: imap.release })
  network.make.mockReset().mockResolvedValue(imap)
})

describe('Shared original message retrieval', () => {
  it('coalesces concurrent render fetches and uses a read-only mailbox and UID fetch', async () => {
    const [first, second] = await Promise.all([renderMail(id), renderMail(id)])
    expect(first).toEqual(second)
    expect(first.html).toContain('Fixture')
    expect(network.make).toHaveBeenCalledTimes(1)
    expect(imap.getMailboxLock).toHaveBeenCalledWith('INBOX', { readOnly: true })
    expect(imap.fetchOne).toHaveBeenCalledWith(1, { source: true }, { uid: true })
    expect(imap.release).toHaveBeenCalledTimes(1)
    expect(imap.logout).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized source even when cached metadata reports a small message', async () => {
    imap.fetchOne.mockResolvedValue({ source: Buffer.alloc(50 * 1024 * 1024 + 1) })
    await expect(renderMail(id)).rejects.toMatchObject({ statusCode: 413 })
    expect(imap.release).toHaveBeenCalledTimes(1)
    expect(imap.logout).toHaveBeenCalledTimes(1)
    expect(await db().prepare('SELECT 1 FROM mail_render_cache WHERE message_id=?').get(id)).toBeNull()
  })

  it('rejects changed mailbox identities and cleans up a failed fetch', async () => {
    imap.mailbox.uidValidity = 2n
    await expect(mailSource(id)).rejects.toMatchObject({ statusCode: 409 })
    expect(imap.fetchOne).not.toHaveBeenCalled()
    expect(imap.release).toHaveBeenCalledTimes(1)
    expect(imap.logout).toHaveBeenCalledTimes(1)
  })
})
