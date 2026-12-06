import { afterAll, describe, expect, it } from 'vitest'
import { Parser } from 'htmlparser2'
import { simpleParser } from 'mailparser'
import { renderDocument, frameCsp } from '../server/lib/mail-render/document'
import { mailFrameBridge } from '../server/lib/mail-render/bridge'
import { createHash } from 'node:crypto'
import { schemeFor } from '../shared/schemes'
import { externalURL, publicAddress } from '../server/lib/mail-render/external'
import { safeImage } from '../server/lib/mail-render/media'
import {
  cacheParsedMail,
  renderMail,
  senderAddress,
  senderAllowed,
  setSenderAllowed,
  type RenderMail,
} from '../server/lib/mail-render/cache'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { getMail } from '../server/lib/search'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==',
  'base64',
)
const mail = (html: string): RenderMail => ({
  html,
  senderAddress: 'news@example.test',
  inlineImages: {},
  baseUrl: null,
})
function elements(html: string) {
  const tags: {
    tag: string
    attributes: Record<string, string>
  }[] = []
  const parser = new Parser({
    onopentag: (tag, attributes) => {
      tags.push({ tag, attributes })
    },
  })
  parser.write(html)
  parser.end()
  return tags
}
describe('Isolated HTML document', () => {
  it('makes zero remote calls before consent and removes active/browser-loading content', async () => {
    const raw = `<html><head><base href="https://cdn.example.test/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><link rel="preload" href="https://evil.example/preload"><style>@import url(https://evil.example/style.css); .hero{background:url(https://evil.example/background.png)} @font-face{font-family:remote;src:url(https://evil.example/font.woff2)}</style></head>
      <body onload="parent.document.cookie"><script>fetch('https://evil.example/script')</script><svg><foreignObject><img src="https://evil.example/svg"></foreignObject></svg><math><mtext><iframe src="https://evil.example/frame"></iframe></mtext></math>
      <form action="https://evil.example/form"><input type=image src="https://evil.example/input"></form><video poster="https://evil.example/video" autoplay></video><img src="https://evil.example/photo.png" srcset="https://evil.example/srcset 2x" onerror="alert(1)"><div background="https://evil.example/legacy.png">Visible</div><a href="javascript:alert(1)" ping="https://evil.example/ping">Unsafe</a><a href="https://example.test/order">Order</a></body></html>`
    const result = await renderDocument(mail(raw), false)
    expect(result.externalCount).toBeGreaterThan(0)
    const parsed = elements(result.document!)
    expect(
      parsed.some(item =>
        ['form', 'input', 'svg', 'math', 'iframe', 'video', 'object', 'embed', 'base'].includes(item.tag),
      ),
    ).toBe(false)
    for (const item of parsed) {
      expect(
        Object.keys(item.attributes).some(
          name => name.startsWith('on') || ['srcset', 'ping', 'srcdoc'].includes(name),
        ),
      ).toBe(false)
      if (item.tag === 'img') expect(item.attributes.src).toMatch(/^data:image\//)
    }
    const scripts = parsed.filter(item => item.tag === 'script')
    expect(scripts).toHaveLength(1)
    expect(scripts[0]!.attributes).toEqual({
      'data-postroom-shortcuts': result.shortcutToken,
      'data-postroom-origin': 'http://localhost:3010',
    })
    const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(result.document!)![1]!
    expect(script).toBe(mailFrameBridge)
    const hash = createHash('sha256').update(script).digest('base64')
    expect(frameCsp()).toContain(`script-src 'sha256-${hash}'; script-src-attr 'none'`)
    expect(result.document).not.toContain("fetch('https://evil.example/script')")
    expect(frameCsp()).toContain("connect-src 'none'")
    expect(frameCsp()).toContain('img-src data:')
    expect(frameCsp()).not.toMatch(/https?:|\*/)
    expect(
      parsed.find(item => item.tag === 'a' && item.attributes.href === 'https://example.test/order')
        ?.attributes,
    ).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' })
  })
  it('preserves tables and directs approved external assets to the browser', async () => {
    const result = await renderDocument(
      mail(
        '<table width="600"><tr><td style="padding:20px;color:#222;background-image:url(https://cdn.example.test/bg.png)"><img src="https://cdn.example.test/logo.png"><b>Receipt</b></td></tr></table>',
      ),
      true,
    )
    expect(result.externalCount).toBe(2)
    expect(result.document).toContain('<table width="600">')
    expect(result.document).toContain('padding:20px;color:#222')
    const image = elements(result.document!).find(item => item.tag === 'img')!
    expect(image.attributes).toMatchObject({
      src: 'https://cdn.example.test/logo.png',
      referrerpolicy: 'no-referrer',
    })
    expect(result.document).toContain('https://cdn.example.test/bg.png')
    for (const directive of [
      "script-src-attr 'none'",
      "connect-src 'none'",
      "frame-src 'none'",
      "form-action 'none'",
    ]) {
      expect(frameCsp(true)).toContain(directive)
    }
    expect(frameCsp(true)).toContain('img-src data: https: http:')
  })
  it('uses a fresh shortcut token per render while keeping the bridge policy fixed', async () => {
    const first = await renderDocument(mail('<p>First</p>'), false)
    const second = await renderDocument(mail('<p>Second</p>'), true)
    expect(first.shortcutToken).toMatch(/^[a-f0-9]{32}$/)
    expect(second.shortcutToken).toMatch(/^[a-f0-9]{32}$/)
    expect(first.shortcutToken).not.toBe(second.shortcutToken)
    const scriptPolicy = (external: boolean) => /(?:^|; )script-src ([^;]+)/.exec(frameCsp(external))![1]
    expect(scriptPolicy(false)).toBe(scriptPolicy(true))
    expect(scriptPolicy(true)).toMatch(/^'sha256-[A-Za-z0-9+/=]+'$/)
    expect(await renderDocument({ ...mail(''), html: null }, false)).toMatchObject({
      document: null,
      shortcutToken: null,
    })
  })
  it('targets the validated parent origin, including the supported loopback alias', async () => {
    const result = await renderDocument(mail('<p>Local development</p>'), false, {}, 'http://127.0.0.1:3010')
    expect(elements(result.document!).find(item => item.tag === 'script')!.attributes).toMatchObject({
      'data-postroom-origin': 'http://127.0.0.1:3010',
    })
    expect(result.document).toContain(mailFrameBridge)
  })
  it('handles stylesheets, escaped CSS URLs, and relative paths through consent', async () => {
    const source = mail(
      '<base href="https://cdn.example.test/mail/"><link rel="stylesheet" href="./mail.css"><style>@import "./extra.css"; .hero{background:u\\72l("./escaped.png")}</style><div class="hero logo">Hello</div>',
    )
    const blocked = await renderDocument(source, false)
    expect(blocked.externalCount).toBe(3)
    expect(
      elements(blocked.document!)
        .filter(item => item.tag === 'link')
        .every(item => !item.attributes.href),
    ).toBe(true)
    expect(blocked.document).not.toContain('@import')
    expect(blocked.document).not.toContain('https://cdn.example.test')
    const allowed = await renderDocument(source, true)
    expect(elements(allowed.document!).find(item => item.tag === 'link')?.attributes.href).toBe(
      'https://cdn.example.test/mail/mail.css',
    )
    expect(allowed.document).toContain('https://cdn.example.test/mail/escaped.png')
    expect(allowed.document).toContain('https://cdn.example.test/mail/extra.css')
  })
  it('does not confuse markers for the first and tenth inline resources', async () => {
    const result = await renderDocument(
      mail(
        Array.from(
          { length: 12 },
          (_, index) => `<img src="data:image/png;base64,${png.toString('base64') + ' '.repeat(index)}">`,
        ).join(''),
      ),
      false,
    )
    const images = elements(result.document!).filter(item => item.tag === 'img')
    expect(images).toHaveLength(12)
    for (const image of images) {
      expect(image.attributes.src).toBe(`data:image/png;base64,${png.toString('base64')}`)
    }
  })
  it('rejects SVG/HTML pretending to be images and safely handles inherited CID keys', async () => {
    await expect(safeImage(Buffer.from('<svg><script>alert(1)</script></svg>'))).rejects.toThrow('raster')
    const result = await renderDocument(
      mail(
        '<img src="cid:toString"><img src="data:image/svg+xml;base64,PHN2Zy8+"><img src="data:image/png;base64,PGh0bWw+Tm90IGFuIGltYWdlPC9odG1sPg==">',
      ),
      true,
    )
    expect(result.failed).toBe(2)
    expect(
      elements(result.document!)
        .filter(item => item.tag === 'img')
        .every(item => item.attributes.src?.startsWith('data:image/')),
    ).toBe(true)
    expect(result.document).not.toContain('image/svg+xml')
  })
})
describe('External content network boundary', () => {
  it('rejects loopback, LAN, metadata, mapped, multicast and non-web destinations', () => {
    for (const value of [
      'http://127.0.0.1/x',
      'http://2130706433/x',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.1/x',
      'http://192.168.1.2/x',
      'http://100.64.0.1/x',
      'http://[::1]/x',
      'http://[::ffff:127.0.0.1]/x',
      'file:///etc/passwd',
      'https://user:pass@example.test/x',
      'https://example.test:8443/x',
    ]) {
      expect(() => externalURL(value), value).toThrow()
    }
    expect(publicAddress('224.0.0.1')).toBe(false)
    expect(publicAddress('93.184.215.14')).toBe(true)
  })
})
describe('MIME cache and per-user sender permission', async () => {
  const alice = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-alice@example.test',
    password: '',
  })
  const bob = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-bob@example.test',
    password: '',
  })
  afterAll(() => {
    for (const account of [alice, bob]) withAccount(account.id, () => undefined)
  })
  it('caches HTML and safe CID images without replacing plain text or trusting display names', async () => {
    await withAccount(alice.id, async () => {
      const mailbox = Number(
        (await db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run())
          .lastInsertRowid,
      )
      const id = Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,'Subject','now','Original text',?,'now')",
            )
            .run(mailbox, hash('Original text'))
        ).lastInsertRowid,
      )
      const parsed = await simpleParser(
        `From: "news@trusted.test" <ActualSender@EXAMPLE.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=x\r\n\r\n--x\r\nContent-Type: text/html\r\n\r\n<b>HTML</b><img src="cid:logo">\r\n--x\r\nContent-Type: image/png\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64\r\n\r\n${png.toString('base64')}\r\n--x--`,
        { skipImageLinks: true, skipTextToHtml: true },
      )
      await cacheParsedMail(id, parsed)
      const cached = await renderMail(id)
      expect(cached.senderAddress).toBe('ActualSender@example.test')
      expect(cached.inlineImages.logo).toMatch(/^data:image\/png/)
      expect(cached.html).toContain('<b>HTML</b>')
      expect((await getMail(id)).text).toBe('Original text')
      expect(await getMail(id)).not.toHaveProperty('html')
      const rendered = await renderDocument(cached, false)
      expect(rendered.document).toContain(cached.inlineImages.logo)
    })
  })
  it('stores permission for one exact sender in one user index only, with revocation', async () => {
    await withAccount(alice.id, async () => {
      await setSenderAllowed('ActualSender@example.test', true)
      expect(await senderAllowed('ActualSender@example.test')).toBe(true)
      expect(await senderAllowed('Other@example.test')).toBe(false)
      expect(await senderAllowed('actualsender@example.test')).toBe(false)
    })
    await withAccount(bob.id, async () =>
      expect(await senderAllowed('ActualSender@example.test')).toBe(false),
    )
    await withAccount(alice.id, async () => {
      await setSenderAllowed('ActualSender@example.test', false)
      expect(await senderAllowed('ActualSender@example.test')).toBe(false)
    })
    expect(
      senderAddress({
        from: {
          text: 'Multiple senders',
          html: '',
          value: [
            { address: 'a@example.test', name: '' },
            { address: 'b@example.test', name: '' },
          ],
        },
      }),
    ).toBeNull()
  })
  it('colours the canvas from known scheme ids only, without changing the CSP', async () => {
    const source = mail('<p style="color:#123456">Hello</p><a href="https://example.test/">x</a>')
    const css = (document: string | null) => /<style>(html\{color-scheme[^<]*)<\/style>/.exec(document!)![1]!
    const csp = (document: string | null) => /Content-Security-Policy" content="([^"]*)"/.exec(document!)![1]!
    const defaults = await renderDocument(source, false)
    expect(css(defaults.document)).toContain('--postroom-canvas:#fff;')
    expect(css(defaults.document)).toContain('--postroom-canvas:#151c1d')
    const mocha = schemeFor('catppuccin-mocha', 'dark')
    const latte = schemeFor('catppuccin-latte', 'light')
    const themed = await renderDocument(source, false, { dark: mocha.id, light: latte.id })
    expect(css(themed.document)).toContain(`--postroom-canvas:${latte.surface};--postroom-ink:${latte.ink}`)
    expect(css(themed.document)).toContain(`--postroom-canvas:${mocha.surface};--postroom-ink:${mocha.ink}`)
    expect(themed.document).toContain('color:#123456')
    const hostile = await renderDocument(source, false, {
      dark: '</style><script>alert(1)</script>',
      light: { surface: 'red' },
    })
    expect(css(hostile.document)).toBe(css(defaults.document))
    expect(hostile.document).not.toContain('alert(1)')
    // A scheme of the wrong mode falls back to its family's variant for that mode.
    const swapped = await renderDocument(source, false, { dark: latte.id, light: mocha.id })
    expect(css(swapped.document)).toBe(css(themed.document))
    expect(csp(themed.document)).toBe(csp(defaults.document))
    expect(csp(themed.document)).toBe(frameCsp(false).replace(/'/g, '&#39;'))
  })
})
