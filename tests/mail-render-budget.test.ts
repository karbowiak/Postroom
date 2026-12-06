import { afterAll, describe, expect, it, vi } from 'vitest'
import { renderDocument, outputTooLarge, type RenderSource } from '../server/lib/mail-render/document'
import { inspectMail } from '../server/lib/mail-source'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'

const source = vi.hoisted(() => ({ raw: '' }))
vi.mock('../server/lib/mail-fetch', () => ({ mailSource: async () => Buffer.from(source.raw) }))

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==',
  'base64',
)
const logo = `data:image/png;base64,${png.toString('base64')}`
// A small message that names the same images many times: every occurrence is a full copy.
const repeated: RenderSource = {
  html: [
    '<style>.hero{background:url(cid:logo)}</style>',
    '<img src="cid:logo">'.repeat(40),
    `<img src="${logo}">`.repeat(20),
    '<img src="cid:missing">'.repeat(10),
    '<p class="hero" style="background-image:url(cid:logo)">Text ünïcode</p>',
  ].join(''),
  inlineImages: { logo },
  baseUrl: null,
}
const unlimited = Number.MAX_SAFE_INTEGER

describe('Rendered output budget', () => {
  it('counts every occurrence of an inline image before it builds the document', async () => {
    const full = await renderDocument(repeated, false, {}, undefined, unlimited)
    const size = Buffer.byteLength(full.document!)
    expect(size).toBeGreaterThan(62 * logo.length)
    const exact = await renderDocument(repeated, false, {}, undefined, size)
    expect(exact.document && Buffer.byteLength(exact.document)).toBe(size)
    expect(exact.fallback).toBeNull()
    const over = await renderDocument(repeated, false, {}, undefined, size - 1)
    expect(over).toMatchObject({ document: null, shortcutToken: null, fallback: outputTooLarge })
    expect(over.externalCount).toBe(full.externalCount)
  })
  it('applies the same limit after consent', async () => {
    const full = await renderDocument(repeated, true, {}, undefined, unlimited)
    const size = Buffer.byteLength(full.document!)
    expect((await renderDocument(repeated, true, {}, undefined, size)).document).not.toBeNull()
    expect((await renderDocument(repeated, true, {}, undefined, size - 1)).fallback).toBe(outputTooLarge)
  })
  it('keeps ordinary messages far below the default limit', async () => {
    const result = await renderDocument({ ...repeated, html: '<img src="cid:logo"><p>Hello</p>' }, false)
    expect(result.fallback).toBeNull()
    expect(result.document).toContain(logo)
  })
})

describe('Inspector budget', async () => {
  const account = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-budget@example.test',
    password: 'fixture',
  })
  afterAll(() => withAccount(account.id, () => undefined))
  it('falls back the same way as the reader', async () => {
    source.raw = `From: news@example.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=x\r\n\r\n--x\r\nContent-Type: text/html\r\n\r\n${'<img src="cid:logo">'.repeat(30)}<p>Hello</p>\r\n--x\r\nContent-Type: image/png\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64\r\n\r\n${png.toString('base64')}\r\n--x--`
    await withAccount(account.id, async () => {
      const mailbox = Number(
        (
          await db()
            .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
            .run(await testMailAccountId())
        ).lastInsertRowid,
      )
      const id = Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,'Budget','now','Hello',?,'now')",
            )
            .run(mailbox, hash('Budget'))
        ).lastInsertRowid,
      )
      const full = await inspectMail(id)
      expect(full.sanitizedHtml).toContain(logo)
      expect(full.sanitizedFallback).toBeNull()
      const limited = await inspectMail(id, Buffer.byteLength(full.sanitizedHtml) - 1)
      expect(limited.sanitizedHtml).toBe('')
      expect(limited.sanitizedFallback).toBe(outputTooLarge)
      expect(limited.html).toBe(full.html)
    })
  })
})
