import sanitizeHtml from 'sanitize-html'
import { Parser } from 'htmlparser2'
import * as css from 'css-tree'
import { randomBytes } from 'node:crypto'
import { domainToUnicode } from 'node:url'
import { externalURL } from './external'
import { safeImage, safeFont } from './media'
import { cidKey, type RenderMail } from './cache'
import { mailFrameBridge, mailFrameCspSource } from './bridge'
import { sanitizeStylesheet, type ResourceKind } from './stylesheet'
import { publicUrl } from '../config'
import { schemeFor, type SchemeMode } from '../../../shared/schemes'
// After consent the browser may load https only: plain http would reach LAN hosts from a
// loopback development server, and an HTTPS app blocks it as mixed content anyway.
export function frameCsp(allowExternal = false) {
  const remote = allowExternal ? ' https:' : ''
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
type Resource = {
  marker: string
  url: string
  kind: ResourceKind
  external: boolean
}
// Upper bound for one rendered document, in bytes. A small message can name one embedded image
// many times, and each occurrence becomes a full copy, so the size is counted before it is built.
export const outputBudget = 12 * 1024 * 1024
export const outputTooLarge = 'This message is too large to show formatted. Showing the text version.'
/** Replaces each marker with its data, or returns null when the result would exceed the budget. */
function expand(content: string, marker: RegExp, replacements: Map<string, string>, room: number) {
  let size = Buffer.byteLength(content)
  // Data URLs are ASCII, so their length is their size in bytes.
  for (const [found] of content.matchAll(marker)) {
    size += (replacements.get(found) ?? blankImage).length - found.length
  }
  return size > room ? null : content.replace(marker, found => replacements.get(found) ?? blankImage)
}
/** Where a link may go: web, mail and phone addresses without credentials. Null removes the href. */
function linkDestination(href: string | undefined, base: string | undefined) {
  if (href?.startsWith('#')) return null
  try {
    const url = new URL(href || '', base)
    const allowed = ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)
    return allowed && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}
/**
 * The real destination replaces the author's title, so the tooltip cannot claim another address.
 * An internationalized host shows its Unicode form and, in brackets, the punycode the browser uses.
 */
function linkTitle(url: URL) {
  const unicode = url.hostname.split('.').some(label => label.startsWith('xn--'))
    ? domainToUnicode(url.hostname)
    : ''
  if (!unicode || unicode === url.hostname) return url.href
  const host = url.port ? `${unicode}:${url.port}` : unicode
  return `${url.href.replace(`//${url.host}`, `//${host}`)} (${url.href})`
}
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  )
/** The document needs the message content only; consent arrives as allowExternal. */
export type RenderSource = Pick<RenderMail, 'html' | 'inlineImages' | 'baseUrl'>
export async function renderDocument(
  mail: RenderSource,
  allowExternal: boolean,
  schemes: MailSchemes = {},
  parentOrigin = publicUrl,
  budget = outputBudget,
) {
  if (!mail.html) return { document: null, shortcutToken: null, externalCount: 0, failed: 0, fallback: null }
  const shortcutToken = randomBytes(16).toString('hex')
  const prefix = randomBytes(16).toString('hex')
  const resources = new Map<string, Resource>()
  const styles: string[] = []
  const replacements = new Map<string, string>()
  let base = mail.baseUrl || undefined
  let skipped = 0
  let omitted = 0
  // Every inline image is a short marker until the size is known; expand() writes the data.
  const markerPrefix = `data:application/x-postroom-${prefix},`
  const cidMarkers = new Map<string, string>()
  function reference(value: string, kind: ResourceKind, source = base): string {
    if (/^cid:/i.test(value)) {
      const key = cidKey(value)
      if (!Object.hasOwn(mail.inlineImages, key)) return blankImage
      const marker = cidMarkers.get(key) ?? `${markerPrefix}c${cidMarkers.size}x`
      cidMarkers.set(key, marker)
      replacements.set(marker, mail.inlineImages[key]!)
      return marker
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
    const marker = `${markerPrefix}${resources.size}x`
    resources.set(key, { marker, url, kind, external })
    return external ? (allowExternal ? url : blankImage) : marker
  }
  function stylesheet(value: string, source = base, inline = false) {
    return sanitizeStylesheet(value, {
      reference: (url, kind) => reference(url, kind, source),
      allowExternal,
      inline,
      omit: () => omitted++,
    })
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
        // css-tree writes the url() so that quotes or brackets in a host cannot end it early.
        if (attrs.background) {
          const url = css.generate({ type: 'Url', value: reference(attrs.background, 'image') })
          attrs.style = (attrs.style || '') + `;background-image:${url}`
        }
        if (tag === 'img') {
          attrs.src = reference(attrs.src || '', 'image')
          attrs.referrerpolicy = 'no-referrer'
        }
        if (tag === 'a') {
          // Written in one order, so a second pass gives the same markup.
          const { href, title, target: _target, rel: _rel, ...rest } = attrs
          const url = linkDestination(href, base)
          const link: Record<string, string> = url ? { href: url.href, title: linkTitle(url) } : {}
          if (!url && title !== undefined) link.title = title
          return { tagName: tag, attribs: { ...rest, ...link, target: '_blank', rel: 'noopener noreferrer' } }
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
  const externalCount = [...resources.values()].filter(resource => resource.external).length + skipped
  const bridge = `<script data-postroom-shortcuts="${shortcutToken}" data-postroom-origin="${escape(parentOrigin)}">${mailFrameBridge}</script>`
  const head = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escape(frameCsp(allowExternal))}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${canvasStyles(schemes)}</style>${bridge}</head><body>`
  const tail = '</body></html>'
  const content = expand(
    `${styles.map(style => `<style>${style}</style>`).join('')}${html}`,
    new RegExp(`${markerPrefix}c?\\d+x`, 'g'),
    replacements,
    budget - Buffer.byteLength(head + tail),
  )
  const counts = { externalCount, failed: failed + skipped + omitted }
  if (content === null) return { document: null, shortcutToken: null, ...counts, fallback: outputTooLarge }
  return { document: head + content + tail, shortcutToken, ...counts, fallback: null }
}
