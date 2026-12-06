import { afterAll, describe, expect, it } from 'vitest'
import { Parser } from 'htmlparser2'
import { simpleParser } from 'mailparser'
import { renderDocument, frameCsp, type RenderSource } from '../server/lib/mail-render/document'
import { mailFrameBridge } from '../server/lib/mail-render/bridge'
import { createHash } from 'node:crypto'
import * as css from 'css-tree'
import { schemeFor } from '../shared/schemes'
import { externalURL, publicAddress } from '../server/lib/mail-render/external'
import { safeImage, attachmentDisposition } from '../server/lib/mail-render/media'
import {
  cacheParsedMail,
  renderMail,
  senderAddress,
  senderAllowed,
  setSenderAllowed,
} from '../server/lib/mail-render/cache'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { getMail } from '../server/lib/search'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==',
  'base64',
)
const mail = (html: string): RenderSource => ({ html, inlineImages: {}, baseUrl: null })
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
    expect(frameCsp(true)).toContain('img-src data: https:;')
    // Plain http would reach LAN hosts on a loopback development server; https only after consent.
    expect(frameCsp(true)).not.toContain('http:')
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
/** The sanitized message: everything after the fixed head that holds the bridge and canvas styles. */
const body = (document: string | null) =>
  document ? /<body>([\s\S]*)<\/body><\/html>$/.exec(document)![1]! : ''
// The renderer emits collected sheets first, as style elements whose CSS has no raw '<'.
const markup = (html: string) => html.replace(/^(?:<style>[^<]*<\/style>)*/, '')
const text = (html: string) => {
  let out = ''
  const parser = new Parser({ ontext: value => (out += value) })
  parser.write(html)
  parser.end()
  return out
}
const linkSchemes = /^(?:https?:|mailto:|tel:)/
type AttackRow = {
  name: string
  html: string
  forbiddenTags: string[]
  forbiddenAttributes: string[]
  forbiddenText?: string[]
  expectedText: string
}
const attacks: AttackRow[] = [
  {
    name: 'script and event handlers',
    html: `<body onload="parent.x=1"><script>window.ran=true</script><img src="data:image/png;base64,${png.toString('base64')}" onerror="alert(1)"><p onclick="alert(1)" onmouseover="alert(2)">Click text</p></body>`,
    forbiddenTags: ['script'],
    forbiddenAttributes: ['onload', 'onerror', 'onclick', 'onmouseover'],
    forbiddenText: ['window.ran'],
    expectedText: 'Click text',
  },
  {
    name: 'svg with foreignObject',
    html: '<svg onload="alert(1)"><foreignObject><p>Inside svg</p><img src="https://evil.example/svg"></foreignObject><animate attributeName="href" to="javascript:alert(1)"/></svg><p>After svg</p>',
    forbiddenTags: ['svg', 'foreignobject', 'animate'],
    forbiddenAttributes: ['onload', 'attributename', 'to'],
    forbiddenText: ['Inside svg', 'evil.example'],
    expectedText: 'After svg',
  },
  {
    name: 'math with an iframe',
    html: '<math><mtext><iframe srcdoc="<script>alert(1)</script>" src="https://evil.example/frame"></iframe></mtext><maction actiontype="statusline">Math text</maction></math><p>After math</p>',
    forbiddenTags: ['math', 'mtext', 'iframe', 'maction'],
    forbiddenAttributes: ['srcdoc', 'src', 'actiontype'],
    forbiddenText: ['evil.example', 'Math text'],
    expectedText: 'After math',
  },
  {
    name: 'form and inputs',
    html: '<form action="https://evil.example/form" method="post"><input name="password" value="x"><input type="image" src="https://evil.example/input"><button formaction="https://evil.example/button">Send</button><select><option>Choice</option></select><textarea>Draft</textarea></form><p>After form</p>',
    forbiddenTags: ['form', 'input', 'button', 'select', 'option', 'textarea'],
    forbiddenAttributes: ['action', 'method', 'formaction', 'name', 'value'],
    forbiddenText: ['evil.example', 'Choice', 'Draft'],
    expectedText: 'After form',
  },
  {
    name: 'meta refresh and base',
    html: '<meta http-equiv="refresh" content="0;url=https://evil.example/"><base href="https://evil.example/" target="_self"><a href="https://example.test/page" target="_self">Link text</a>',
    forbiddenTags: ['meta', 'base'],
    forbiddenAttributes: ['http-equiv', 'content'],
    forbiddenText: ['evil.example'],
    expectedText: 'Link text',
  },
  {
    name: 'script links',
    html: '<a href="javascript:alert(1)">One</a><a href="  JaVaScRiPt:alert(2)">Two</a><a href="java&#x09;script:alert(3)">Three</a><a href="data:text/html,<script>alert(4)</script>">Four</a><a href="vbscript:msgbox(5)">Five</a><a href="blob:https://example.test/x">Six</a>',
    forbiddenTags: [],
    forbiddenAttributes: [],
    forbiddenText: ['alert(', 'msgbox', 'blob:'],
    expectedText: 'OneTwoThreeFourFiveSix',
  },
  {
    name: 'escaped CSS imports and bindings',
    html: '<style>@\\69mport url("data:text/css,p{color:red}"); @IMPORT url(http://127.0.0.1/a.css); @import "https://10.0.0.1/b.css"; p{behavior:url(https://evil.example/x.htc);-moz-binding:url(https://evil.example/x.xml#b)}</style><p style="beh\\61vior:url(https://evil.example/y.htc)">Styled</p>',
    forbiddenTags: [],
    forbiddenAttributes: [],
    forbiddenText: [
      '@import',
      'behavior',
      'binding',
      '127.0.0.1',
      '10.0.0.1',
      'evil.example',
      'data:text/css',
    ],
    expectedText: 'Styled',
  },
]
// Escaped, unquoted url( is a url token in the browser (CSS Syntax 3, consume an ident-like
// token) but a Raw node in css-tree, so the rewriter never saw it.
const escapedReferences = [
  'u\\72l(https://track.example.test/a)',
  'u\\rl(https://track.example.test/b)',
  '\\75rl(https://track.example.test/c)',
  'U\\52L(https://track.example.test/d)',
  'src(https://track.example.test/e)',
]
const escapedPlacements: [string, (reference: string) => string][] = [
  [
    'a style element',
    ref => `<style>.x{background:${ref}}</style><p class="x" style="color:#123456">Text</p>`,
  ],
  ['a style attribute', ref => `<p style="background:${ref};color:#123456">Text</p>`],
  [
    'image-set',
    ref => `<style>.x{background:image-set(${ref} 1x)}</style><p class="x" style="color:#123456">Text</p>`,
  ],
  [
    '@font-face',
    ref => `<style>@font-face{font-family:F;src:${ref}}</style><p style="color:#123456">Text</p>`,
  ],
  [
    'a custom property',
    ref => `<style>.x{--bg:${ref};background:var(--bg)}</style><p class="x" style="color:#123456">Text</p>`,
  ],
]
describe('CSS resource references', () => {
  describe.each([false, true])('with consent %s', allowExternal => {
    describe.each(escapedPlacements)('in %s', (_, place) => {
      it.each(escapedReferences)('never emits %s', async reference => {
        const result = await renderDocument(mail(place(reference)), allowExternal)
        expect(result.document).not.toContain('track.example.test')
        expect(result.failed).toBe(1)
        expect(result.document).toContain('color:#123456')
      })
    })
    it('drops an escaped data URL that would skip the raster check', async () => {
      const result = await renderDocument(
        mail('<style>.x{background:u\\72l(data:image/svg+xml;base64,PHN2Zy8+)}</style><p class="x">Text</p>'),
        allowExternal,
      )
      expect(result.document).not.toContain('image/svg+xml')
    })
    it('rewrites quoted src() like url()', async () => {
      const result = await renderDocument(
        mail(
          '<style>.a{background:src("https://10.0.0.1/lan.png")}.b{background:src("https://track.example.test/s.png")}</style><p class="a b">Text</p>',
        ),
        allowExternal,
      )
      expect(result.document).not.toContain('10.0.0.1')
      expect(result.externalCount).toBe(1)
      if (!allowExternal) expect(result.document).not.toContain('track.example.test')
      else expect(result.document).toContain('src("https://track.example.test/s.png")')
    })
    it('keeps ordinary newsletter CSS, including old hacks that parse', async () => {
      const result = await renderDocument(
        mail(
          '<style>@media only screen and (max-width:600px){.col{width:100%!important}}.x{*zoom:1;color:#222}</style><p class="col x">Text</p>',
        ),
        allowExternal,
      )
      expect(result.document).toContain(
        '@media only screen and (max-width:600px){.col{width:100%!important}}',
      )
      expect(result.document).toContain('.x{*zoom:1;color:#222}')
      expect(result.failed).toBe(0)
    })
    it('keeps selectors it cannot parse, and drops a rule whose selector spells a resource', async () => {
      const result = await renderDocument(
        mail(
          '<style>.a:foo(x y z){color:red}u\\72l(https://track.example.test/x){color:red}.y{color:blue}</style><p class="y">Text</p>',
        ),
        allowExternal,
      )
      expect(result.document).toContain('.a:foo(x y z){color:red}')
      expect(result.document).toContain('.y{color:blue}')
      expect(result.document).not.toContain('track.example.test')
    })
  })
  it('builds the legacy background attribute as one well-formed declaration', async () => {
    const result = await renderDocument(
      mail(
        '<table><tr><td background="https://a&quot;b.example/x.png" style="color:#123456">Cell</td></tr></table>',
      ),
      true,
    )
    const style = elements(body(result.document)).find(item => item.tag === 'td')!.attributes.style!
    const declarations: string[] = []
    const urls: string[] = []
    css.walk(css.parse(style, { context: 'declarationList' }), node => {
      if (node.type === 'Declaration') declarations.push(node.property)
      if (node.type === 'Url') urls.push(node.value)
      expect(node.type).not.toBe('Raw')
    })
    expect(declarations).toEqual(['color', 'background-image'])
    expect(urls).toEqual(['https://a"b.example/x.png'])
  })
})
describe('Active content under both consent states', () => {
  describe.each([false, true])('with consent %s', allowExternal => {
    it.each(attacks)('removes $name', async row => {
      const result = await renderDocument(mail(row.html), allowExternal)
      const content = body(result.document)
      const parsed = elements(content)
      for (const item of parsed) {
        expect(row.forbiddenTags, `<${item.tag}> survived`).not.toContain(item.tag)
        for (const name of Object.keys(item.attributes)) {
          expect(row.forbiddenAttributes, `${name} on <${item.tag}>`).not.toContain(name)
          expect(name, `<${item.tag}>`).not.toMatch(/^on/)
        }
        if (item.tag === 'a') {
          if (item.attributes.href) expect(item.attributes.href).toMatch(linkSchemes)
          expect(item.attributes).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' })
        }
        if (item.tag === 'img') expect(item.attributes.src).toMatch(/^(?:data:image\/|https:)/)
      }
      for (const fragment of row.forbiddenText || []) expect(content).not.toContain(fragment)
      expect(text(content).replace(/\s+/g, '')).toContain(row.expectedText.replace(/\s+/g, ''))
      expect([...result.document!.matchAll(/<script\b/g)]).toHaveLength(1)
    })
  })
})
// Every element name in the HTML standard, plus obsolete and foreign ones a sender might try.
// plaintext is last: in both parsers it turns the rest of the document into text.
const everyElement =
  'a abbr acronym address applet area article aside audio b base basefont bdi bdo bgsound big blink blockquote body br button canvas caption center cite code col colgroup data datalist dd del details dfn dialog dir div dl dt em embed fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins isindex kbd keygen label legend li link listing main map mark marquee math menu menuitem meta meter nav nobr noembed noframes noscript object ol optgroup option output p param picture portal pre progress q rp rt ruby s samp script search section select slot small source spacer span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track tt u ul var video wbr xmp plaintext'.split(
    ' ',
  )
// Widening this list is a security decision: add the tag here only together with a review.
const allowedTags = [
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'center',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'font',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'li',
  'link',
  'ol',
  'p',
  'pre',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]
// Known mutation-XSS shapes: raw-text and foreign-content switches, foster parenting,
// markup inside attributes and comments, and misnested formatting.
const mutationCorpus = [
  '<svg><style><img src=x onerror=alert(1)></style></svg>',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>',
  '<math><mi><mglyph><svg><mtext><textarea><path id="</textarea><img onerror=alert(1) src=1>"></path></textarea></mtext></svg></mglyph></mi></math>',
  '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">text</p></noscript>',
  '<title><img src=x onerror=alert(1)></title><p>After title</p>',
  '<textarea><img src=x onerror=alert(1)></textarea><p>After textarea</p>',
  '<xmp><img src=x onerror=alert(1)></xmp>',
  '<template><style></template><img src=x onerror=alert(1)></style></template>',
  '<select><template><style><img src=x onerror=alert(1)></style></template></select>',
  '<table><a href="https://example.test/">Foster</a><tr><td>Cell</td></tr></table>',
  '<table><tr><td>One<td>Two<tr><td>Three</table><p>After table</p>',
  '<p title="</p><script>alert(1)</script>">Attribute</p>',
  '<div id="</style><script>alert(1)</script>" class="&lt;img src=x onerror=alert(1)&gt;">Quoted</div>',
  '<!--><img src=x onerror=alert(1)>--><p>Comment</p>',
  '<![CDATA[><img src=x onerror=alert(1)>]]><p>CDATA</p>',
  '<b><p>Bold<i>Italic</b>Plain</i></p>',
  '<a href="https://example.test/"><a href="https://example.test/two">Nested</a></a>',
  '<p style="color:red;background:url(data:image/png;base64,' + png.toString('base64') + ')">Inline</p>',
  '<style>p{color:red}</style><style>@media (max-width:600px){p{color:blue}}</style><p>Styled</p>',
  '<img src="cid:missing" alt="&quot;onerror=alert(1)"><font face="&lt;/style&gt;">Face</font>',
  '<pre>\n\nLeading newlines</pre><pre>Plain</pre>',
]
describe('Sanitizer stability', () => {
  it('pins the exact set of elements that survive', async () => {
    const html = everyElement
      .map(tag => (tag === 'link' ? '<link rel="stylesheet">' : `<${tag}>${tag}</${tag}>`))
      .join('')
    for (const allowExternal of [false, true]) {
      const tags = new Set(
        elements(markup(body((await renderDocument(mail(html), allowExternal)).document))).map(
          item => item.tag,
        ),
      )
      expect([...tags].sort()).toEqual(allowedTags)
    }
  })
  it.each(mutationCorpus)('is idempotent and emits only allowed markup for %s', async html => {
    for (const allowExternal of [false, true]) {
      const once = body((await renderDocument(mail(html), allowExternal)).document)
      const twice = once ? body((await renderDocument(mail(once), allowExternal)).document) : ''
      expect(twice).toBe(once)
      for (const item of elements(markup(once))) {
        expect(allowedTags).toContain(item.tag)
        expect(Object.keys(item.attributes).some(name => name.startsWith('on'))).toBe(false)
      }
      expect(once).not.toMatch(/<(?:script|svg|math|iframe|textarea|title|noscript|template|xmp)\b/i)
    }
  })
})
const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff])
const le = (value: number, bytes: number) => {
  const out = Buffer.alloc(bytes)
  out.writeUIntLE(value, 0, bytes)
  return out
}
const be32 = (value: number) => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}
// Headers only: the checks read dimensions, so no fixture needs real pixel data.
const jpeg = (width: number, height: number) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'),
    Buffer.from([0xff, 0xff, 0xc2, 0x00, 0x11, 0x08]),
    u16(height),
    u16(width),
    Buffer.from([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]),
  ])
const riff = (chunk: string, body: Buffer) =>
  Buffer.concat([
    Buffer.from('RIFF'),
    le(12 + body.length, 4),
    Buffer.from('WEBP'),
    Buffer.from(chunk),
    le(body.length, 4),
    body,
  ])
const webp = {
  lossy: (width: number, height: number) =>
    riff('VP8 ', Buffer.concat([Buffer.from([0x10, 2, 0, 0x9d, 1, 0x2a]), le(width, 2), le(height, 2)])),
  lossless: (width: number, height: number) =>
    riff('VP8L', Buffer.concat([Buffer.from([0x2f]), le((((height - 1) << 14) | (width - 1)) >>> 0, 4)])),
  extended: (width: number, height: number) =>
    riff('VP8X', Buffer.concat([Buffer.alloc(4), le(width - 1, 3), le(height - 1, 3)])),
}
const box = (type: string, body: Buffer) => Buffer.concat([be32(8 + body.length), Buffer.from(type), body])
const ispe = (width: number, height: number) =>
  box('ispe', Buffer.concat([Buffer.alloc(4), be32(width), be32(height)]))
const avif = (...extents: Buffer[]) =>
  Buffer.concat([
    box('ftyp', Buffer.from('avif\0\0\0\0avifmif1')),
    box('meta', Buffer.concat([Buffer.alloc(4), box('iprp', box('ipco', Buffer.concat(extents)))])),
  ])
describe('Inline image dimensions and downloads', () => {
  // VP8L and VP8X store width and height minus one, so they cannot express zero.
  it.each([
    ['JPEG', jpeg, true],
    ['lossy WebP', webp.lossy, true],
    ['lossless WebP', webp.lossless, false],
    ['extended WebP', webp.extended, false],
    ['AVIF', (width: number, height: number) => avif(ispe(width, height)), true],
  ])('checks the pixel count of %s', async (_, image, zero) => {
    expect(await safeImage(image(600, 400))).toMatch(/^data:image\/(?:jpeg|webp|avif);base64,/)
    await expect(safeImage(image(5000, 4001))).rejects.toThrow('dimensions')
    if (zero) await expect(safeImage(image(0, 400))).rejects.toThrow('dimensions')
  })
  it('finds a large AVIF extent behind a small decoy and rejects a JPEG without a frame header', async () => {
    await expect(safeImage(avif(ispe(10, 10), ispe(60000, 60000)))).rejects.toThrow('dimensions')
    await expect(safeImage(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 2, 3, 4, 5, 6]))).rejects.toThrow(
      'dimensions',
    )
  })
  it('names a download with an exact UTF-8 filename and a safe ASCII fallback', () => {
    const name = "Rapport d'été (final)*!.pdf"
    const header = attachmentDisposition(name)
    expect(header).toBe(
      `attachment; filename="Rapport d'_t_ (final)*!.pdf"; filename*=UTF-8''Rapport%20d%27%C3%A9t%C3%A9%20%28final%29%2A%21.pdf`,
    )
    expect(decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(header)![1]!)).toBe(name)
    const hostile = attachmentDisposition('a"b\\c\r\n; filename=x.exe')
    expect(hostile).toMatch(/^attachment; filename="abc__; filename=x\.exe"; filename\*=UTF-8''[\w%.-]+$/)
    expect(hostile).not.toMatch(/[\r\n]/)
  })
})
describe('Link destinations', () => {
  it('replaces the author title with the real destination, with Unicode and punycode for IDN hosts', async () => {
    const result = await renderDocument(
      {
        ...mail(
          '<a href="https://evil.example/login" title="https://bank.example/login">Your bank</a><a href="https://bücher.example/a?q=1">Books</a><a href="https://xn--pple-43d.com:443/">Apple</a><a href="https://xn--pple-43d.com:8443/x">Port</a><a href="mailto:help@example.test" title="Support">Mail</a><a href="./relative" title="Elsewhere">Relative</a><a href="#top" title="Top">Anchor</a><a href="javascript:alert(1)" title="https://bank.example/">Script</a>',
        ),
        baseUrl: 'https://news.example.test/issue/',
      },
      false,
    )
    const links = elements(body(result.document))
      .filter(item => item.tag === 'a')
      .map(item => [item.attributes.href, item.attributes.title])
    expect(links).toEqual([
      ['https://evil.example/login', 'https://evil.example/login'],
      [
        'https://xn--bcher-kva.example/a?q=1',
        'https://bücher.example/a?q=1 (https://xn--bcher-kva.example/a?q=1)',
      ],
      ['https://xn--pple-43d.com/', 'https://аpple.com/ (https://xn--pple-43d.com/)'],
      ['https://xn--pple-43d.com:8443/x', 'https://аpple.com:8443/x (https://xn--pple-43d.com:8443/x)'],
      ['mailto:help@example.test', 'mailto:help@example.test'],
      ['https://news.example.test/issue/relative', 'https://news.example.test/issue/relative'],
      [undefined, 'Top'],
      [undefined, 'https://bank.example/'],
    ])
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
    password: 'fixture',
  })
  const bob = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-bob@example.test',
    password: 'fixture',
  })
  afterAll(() => {
    for (const account of [alice, bob]) withAccount(account.id, () => undefined)
  })
  it('caches HTML and safe CID images without replacing plain text or trusting display names', async () => {
    await withAccount(alice.id, async () => {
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
