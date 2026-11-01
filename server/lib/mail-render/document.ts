import sanitizeHtml from 'sanitize-html'
import { Parser } from 'htmlparser2'
import * as css from 'css-tree'
import { randomBytes } from 'node:crypto'
import { externalURL } from './external'
import { safeImage, safeFont } from './media'
import { cidKey, type RenderMail } from './cache'
import { mailFrameBridge, mailFrameCspSource } from './bridge'
import { publicUrl } from '../config'
import { schemeFor, type SchemeMode } from '../../../shared/schemes'
export function frameCsp(allowExternal = false) {
  const remote = allowExternal ? ' https: http:' : ''
  return `default-src 'none'; script-src ${mailFrameCspSource}; script-src-attr 'none'; style-src 'unsafe-inline'${remote}; img-src data:${remote}; font-src data:${remote}; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`
}
const blankImage = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(at => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}
// Canvas matches the scheme's card colour. Links use the blue hue when readable on it,
// else the accent, else plain ink. Every value comes from the static scheme table, never from input.
function canvasColors(id: unknown, mode: SchemeMode) {
  const scheme = schemeFor(id, mode)
  if (scheme.family === 'postroom') {
    return mode === 'dark'
      ? { canvas: '#151c1d', ink: '#eff0f1', link: '#93bbff' }
      : { canvas: '#fff', ink: '#202124', link: '#1565c0' }
  }
  const link = [scheme.palette.blue, scheme.accent].find(color => contrast(color, scheme.surface) >= 4.5)
  return { canvas: scheme.surface, ink: scheme.ink, link: link || scheme.ink }
}
export type MailSchemes = {
  dark?: unknown
  light?: unknown
}
// The iframe's color-scheme follows Postroom. Embedded media queries inherit
// that scheme, so switching themes changes the canvas without reloading assets.
export function canvasStyles(schemes: MailSchemes = {}) {
  const light = canvasColors(schemes.light, 'light')
  const dark = canvasColors(schemes.dark, 'dark')
  return `html{color-scheme:light dark;--postroom-canvas:${light.canvas};--postroom-ink:${light.ink};--postroom-link:${light.link};background:var(--postroom-canvas)}body{margin:0;padding:16px;color:var(--postroom-ink);background:var(--postroom-canvas);font:14px/1.5 Arial,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}a{color:var(--postroom-link);overflow-wrap:anywhere}@media(max-width:600px){body{padding:8px}table{width:100%!important;max-width:100%!important}table,td,th,div{min-width:0!important}img{max-width:100%!important;height:auto!important}}@media(prefers-color-scheme:dark){html{--postroom-canvas:${dark.canvas};--postroom-ink:${dark.ink};--postroom-link:${dark.link}}}`
}
type ResourceKind = 'image' | 'font' | 'css'
type Resource = {
  marker: string
  url: string
  kind: ResourceKind
  external: boolean
}
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  )
export async function renderDocument(
  mail: RenderMail,
  allowExternal: boolean,
  schemes: MailSchemes = {},
  parentOrigin = publicUrl,
) {
  if (!mail.html) return { document: null, shortcutToken: null, externalCount: 0, failed: 0 }
  const shortcutToken = randomBytes(16).toString('hex')
  const prefix = randomBytes(16).toString('hex')
  const resources = new Map<string, Resource>()
  const styles: string[] = []
  const replacements = new Map<string, string>()
  let base = mail.baseUrl || undefined
  let skipped = 0
  function reference(value: string, kind: ResourceKind, source = base): string {
    if (/^cid:/i.test(value)) {
      const key = cidKey(value)
      return Object.hasOwn(mail.inlineImages, key) ? mail.inlineImages[key]! : blankImage
    }
    const embedded = /^data:(image\/[a-z0-9.+-]+|font\/woff2?);base64,([a-z0-9+/=\s]+)$/i.exec(value)
    let url: string
    let external = true
    if (embedded) {
      if (value.length > 4 * 1024 * 1024) return blankImage
      url = value
      external = false
    } else {
      try {
        url = externalURL(value, source).href
      } catch {
        return blankImage
      }
    }
    const key = kind + ':' + url
    const prior = resources.get(key)
    if (prior) return prior.external ? (allowExternal ? prior.url : blankImage) : prior.marker
    if (resources.size >= 200) {
      skipped++
      return blankImage
    }
    const marker = `data:application/x-postroom-${prefix},${resources.size}x`
    resources.set(key, { marker, url, kind, external })
    return external ? (allowExternal ? url : blankImage) : marker
  }
  function stylesheet(value: string, source = base, inline = false) {
    if (value.length > 128 * 1024) return ''
    try {
      const ast = css.parse(value, {
        context: inline ? 'declarationList' : 'stylesheet',
        parseCustomProperty: true,
      })
      css.walk(ast, {
        enter(
          this: css.WalkContext,
          node: css.CssNode,
          item: css.ListItem<css.CssNode>,
          list: css.List<css.CssNode>,
        ) {
          if (node.type === 'Function' || node.type === 'Atrule') {
            node.name = css.ident.decode(node.name).toLowerCase()
          }
          if (node.type === 'Declaration') node.property = css.ident.decode(node.property)
          if (
            node.type === 'Atrule' &&
            ['import', 'charset', 'namespace'].includes(node.name.toLowerCase())
          ) {
            if (node.name.toLowerCase() === 'import' && node.prelude) {
              const link = css.find(node.prelude, part => part.type === 'Url' || part.type === 'String')
              if (link && (link.type === 'Url' || link.type === 'String')) {
                const url = reference(link.value, 'css', source)
                if (allowExternal && /^https?:/.test(url)) {
                  link.value = url
                  return this.skip
                }
              }
            }
            if (item && list) list.remove(item)
            return this.skip
          }
          if (node.type === 'Declaration' && /^(?:behavior|-moz-binding)$/i.test(node.property)) {
            if (item && list) list.remove(item)
            return this.skip
          }
          if (node.type === 'Url') {
            node.value = reference(
              node.value,
              this.atrule?.name.toLowerCase() === 'font-face' ? 'font' : 'image',
              source,
            )
          }
          if (
            node.type === 'String' &&
            this.function &&
            /^(?:url|(?:-webkit-)?image-set)$/i.test(this.function.name)
          ) {
            node.value = reference(node.value, this.atrule?.name === 'font-face' ? 'font' : 'image', source)
          }
        },
      })
      // CSS is emitted only inside controlled style elements/attributes. Escape
      // raw '<' so CSS strings cannot terminate a style element in the HTML parser.
      return css.generate(ast).replace(/</g, '\\3c ')
    } catch {
      return ''
    }
  }
  let inStyle = false
  let style = ''
  const parser = new Parser(
    {
      onopentag(tag, attributes) {
        if (tag === 'base' && !base) {
          try {
            base = externalURL(attributes.href || '').href
          } catch {
            // An unusable <base> is ignored; relative links then stay unresolved.
          }
        }
        if (tag === 'style') {
          inStyle = true
          style = ''
        }
        if (tag === 'link' && attributes.rel?.toLowerCase() === 'stylesheet') {
          reference(attributes.href || '', 'css')
        }
      },
      ontext(text) {
        if (inStyle) style += text
      },
      onclosetag(tag) {
        if (tag === 'style' && inStyle) {
          styles.push(stylesheet(style))
          inStyle = false
        }
      },
    },
    { decodeEntities: true },
  )
  parser.write(mail.html)
  parser.end()
  const html = sanitizeHtml(mail.html, {
    allowedTags: [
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
    ],
    allowedAttributes: {
      '*': [
        'style',
        'class',
        'id',
        'title',
        'dir',
        'lang',
        'align',
        'valign',
        'width',
        'height',
        'bgcolor',
        'role',
        'aria-label',
      ],
      a: ['href', 'target', 'rel', 'title', 'style', 'class', 'id'],
      img: ['src', 'alt', 'width', 'height', 'style', 'class', 'title', 'referrerpolicy'],
      link: ['rel', 'href', 'media', 'type', 'referrerpolicy'],
      table: [
        'cellspacing',
        'cellpadding',
        'border',
        'width',
        'height',
        'align',
        'style',
        'class',
        'bgcolor',
        'role',
      ],
      td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'class', 'bgcolor'],
      th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'style', 'class', 'bgcolor'],
      font: ['color', 'face', 'size', 'style'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'data'],
    allowedSchemesByTag: {
      img: allowExternal ? ['data', 'http', 'https'] : ['data'],
      link: ['http', 'https'],
      a: ['http', 'https', 'mailto', 'tel'],
    },
    allowProtocolRelative: false,
    nonTextTags: [
      'script',
      'style',
      'textarea',
      'option',
      'xmp',
      'noscript',
      'iframe',
      'object',
      'embed',
      'svg',
      'math',
      'template',
    ],
    parseStyleAttributes: false,
    nestingLimit: 80,
    transformTags: {
      '*': (tag, attributes) => {
        const attrs = { ...attributes }
        if (tag === 'body') tag = 'div'
        if (tag === 'link') {
          if (attrs.rel?.toLowerCase() !== 'stylesheet') return { tagName: 'span', attribs: {} }
          const url = reference(attrs.href || '', 'css')
          if (allowExternal && /^https?:/.test(url)) attrs.href = url
          else delete attrs.href
          attrs.rel = 'stylesheet'
          attrs.referrerpolicy = 'no-referrer'
        }
        if (attrs.style) attrs.style = stylesheet(attrs.style, base, true)
        // Legacy HTML background attributes are converted through the same resource path.
        if (attrs.background) {
          attrs.style =
            (attrs.style || '') + `;background-image:url("${reference(attrs.background, 'image')}")`
        }
        if (tag === 'img') {
          attrs.src = reference(attrs.src || '', 'image')
          attrs.referrerpolicy = 'no-referrer'
        }
        if (tag === 'a') {
          if (attrs.href?.startsWith('#')) {
            delete attrs.href
          } else {
            try {
              const url = new URL(attrs.href || '', base)
              if (
                !['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) ||
                url.username ||
                url.password
              ) {
                delete attrs.href
              } else {
                attrs.href = url.href
              }
            } catch {
              delete attrs.href
            }
          }
          attrs.target = '_blank'
          attrs.rel = 'noopener noreferrer'
        }
        return { tagName: tag, attribs: attrs }
      },
    },
  })
  let failed = 0
  // Only inline MIME/data assets are processed here. All approved external
  // loading happens in the browser, inside the opaque sandbox and its CSP.
  await Promise.all(
    [...resources.values()]
      .filter(resource => !resource.external)
      .map(async resource => {
        try {
          const body = Buffer.from(resource.url.slice(resource.url.indexOf(',') + 1), 'base64')
          replacements.set(
            resource.marker,
            resource.kind === 'image' ? await safeImage(body) : safeFont(body),
          )
        } catch {
          replacements.set(resource.marker, blankImage)
          failed++
        }
      }),
  )
  let content = `${styles.map(style => `<style>${style}</style>`).join('')}${html}`
  for (const [marker, value] of replacements) content = content.split(marker).join(value)
  const externalCount = [...resources.values()].filter(resource => resource.external).length + skipped
  const bridge = `<script data-postroom-shortcuts="${shortcutToken}" data-postroom-origin="${escape(parentOrigin)}">${mailFrameBridge}</script>`
  const document = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escape(frameCsp(allowExternal))}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${canvasStyles(schemes)}</style>${bridge}</head><body>${content}</body></html>`
  return { document, shortcutToken, externalCount, failed: failed + skipped }
}
