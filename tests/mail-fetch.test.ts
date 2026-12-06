import { testMailAccountId } from './helpers/accounts'
import { createError, defineEventHandler, getQuery, getRouterParam, setHeaders } from 'h3'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { databaseAccountId } from '../server/lib/postgres'
import { positiveIntegerParam, validateInput } from '../server/utils/validation'
import { requestEvent, responseHeader } from './helpers/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
    .prepare("INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'INBOX','Inbox','1')")
    .run(await testMailAccountId())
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

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))
const attachmentTool = import.meta.glob<{
  default: { handler: (input: Record<string, number>) => Promise<unknown> }
}>('../server/mcp/tools/mail-attachment-get.ts', { eager: true })[
  '../server/mcp/tools/mail-attachment-get.ts'
]!.default
describe('HTTP and MCP attachment reads', () => {
  beforeEach(() => {
    const accountId = databaseAccountId()
    setRequestAccountResolver(() => ({ accountId, mcpScopes: ['mail.read'] }))
    vi.stubGlobal('defineEventHandler', defineEventHandler)
    vi.stubGlobal('positiveIntegerParam', positiveIntegerParam)
    vi.stubGlobal('validateInput', validateInput)
    vi.stubGlobal('getRouterParam', getRouterParam)
    vi.stubGlobal('setHeaders', setHeaders)
    vi.stubGlobal('getQuery', getQuery)
    vi.stubGlobal('createError', createError)
  })
  afterEach(() => {
    setRequestAccountResolver(undefined)
    vi.unstubAllGlobals()
  })
  function downloadEvent(search = '') {
    const event = requestEvent(new Request(`https://example.test/api/mail/${id}/attachments/0${search}`))
    event.context.params = { id: String(id), index: '0' }
    return event
  }
  const readChunk = () => attachmentTool.handler({ id, index: 0, offset: 1, length: 2 })
  it.each([
    ['stale mailbox', 409],
    ['oversized fetched source', 413],
    ['oversized indexed source', 413],
    ['missing attachment', 404],
  ] as const)('reports a %s through both adapters', async (failure, status) => {
    if (failure === 'stale mailbox') imap.mailbox.uidValidity = 2n
    if (failure === 'oversized fetched source') {
      imap.fetchOne.mockResolvedValue({ source: Buffer.alloc(50 * 1024 * 1024 + 1) })
    }
    if (failure === 'oversized indexed source') {
      await db()
        .prepare('UPDATE messages SET size=? WHERE id=?')
        .run(50 * 1024 * 1024 + 1, id)
    }
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    await expect(download(downloadEvent())).rejects.toMatchObject({ statusCode: status })
    expect(await readChunk()).toMatchObject({ isError: true, structuredContent: { status } })
    if (failure === 'oversized indexed source') {
      expect(network.make).not.toHaveBeenCalled()
    } else {
      expect(imap.release).toHaveBeenCalledTimes(2)
      expect(imap.logout).toHaveBeenCalledTimes(2)
    }
  })
  it('sends the original bytes over HTTP and a bounded base64 slice over MCP', async () => {
    const bytes = Buffer.from([0, 0xff, 0x80, 13, 10])
    imap.fetchOne.mockResolvedValue({
      source: Buffer.from(
        [
          'Content-Type: application/octet-stream',
          'Content-Disposition: attachment; filename="fixture.bin"',
          'Content-Transfer-Encoding: base64',
          '',
          bytes.toString('base64'),
        ].join('\r\n'),
      ),
    })
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    const event = downloadEvent()
    expect(await download(event)).toEqual(bytes)
    expect(responseHeader(event, 'content-type')).toBe('application/octet-stream')
    expect(responseHeader(event, 'content-disposition')).toContain('fixture.bin')
    expect(await readChunk()).toMatchObject({
      structuredContent: {
        filename: 'fixture.bin',
        size: 5,
        offset: 1,
        nextOffset: 3,
        encoding: 'base64',
        data: bytes.subarray(1, 3).toString('base64'),
      },
    })
  })
  function attach(type: string, name: string, bytes: Buffer) {
    imap.fetchOne.mockResolvedValue({
      source: Buffer.from(
        [
          `Content-Type: ${type}`,
          `Content-Disposition: attachment; filename="${name}"`,
          'Content-Transfer-Encoding: base64',
          '',
          bytes.toString('base64'),
        ].join('\r\n'),
      ),
    })
  }
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
  it('previews a PDF inline in a same-origin frame, and still downloads it as an opaque file', async () => {
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    attach('application/octet-stream', 'report.pdf', Buffer.from('%PDF-1.7\n%fixture'))
    const preview = downloadEvent('?preview=1')
    await download(preview)
    expect(responseHeader(preview, 'content-type')).toBe('application/pdf')
    expect(responseHeader(preview, 'content-disposition')).toMatch(/^inline; filename="report.pdf"/)
    expect(responseHeader(preview, 'x-frame-options')).toBe('SAMEORIGIN')
    expect(responseHeader(preview, 'content-security-policy')).toBe("frame-ancestors 'self'")
    const plain = downloadEvent()
    await download(plain)
    expect(responseHeader(plain, 'content-type')).toBe('application/octet-stream')
    expect(responseHeader(plain, 'content-disposition')).toMatch(/^attachment; /)
    expect(responseHeader(plain, 'x-frame-options')).toBe('')
  })
  it('previews a raster image as a sandboxed document that no page can frame', async () => {
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    attach('application/pdf', 'photo.pdf', png)
    const event = downloadEvent('?preview=1')
    await download(event)
    expect(responseHeader(event, 'content-type')).toBe('image/png')
    expect(responseHeader(event, 'content-security-policy')).toBe(
      "default-src 'none'; sandbox; frame-ancestors 'none'",
    )
    expect(responseHeader(event, 'x-frame-options')).toBe('')
  })
  it.each([
    ['image/svg+xml', 'logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')],
    ['application/pdf', 'fake.pdf', Buffer.from('<html><script>alert(1)</script>')],
    ['text/html', 'page.html', Buffer.from('<p>hi</p>')],
  ])('refuses to preview %s, whatever it is called', async (type, name, bytes) => {
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    attach(type, name, bytes)
    await expect(download(downloadEvent('?preview=1'))).rejects.toMatchObject({ statusCode: 415 })
  })
  it('rejects an unknown preview value', async () => {
    const { default: download } = await import('../server/api/mail/[id]/attachments/[index].get')
    await expect(download(downloadEvent('?preview=yes'))).rejects.toMatchObject({ statusCode: 400 })
  })
})
