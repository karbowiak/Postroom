import { randomBytes } from 'node:crypto'
import { Parser } from 'htmlparser2'
import { defineNitroPlugin } from 'nitropack/runtime'
import { applyTransportSecurity } from '../middleware/security'
import { allowedOrigin } from '../lib/auth'
import { publicUrl } from '../lib/config'

/** Stamp the tags emitted by Nuxt's head manager. Leave page markup and teleports alone. */
function nonceHeadTags(chunk: string, nonce: string) {
  const parts: string[] = []
  let copied = 0
  const parser = new Parser({
    onopentag(name, attrs) {
      if (
        name === 'script' ||
        (name === 'link' && (attrs.rel === 'modulepreload' || attrs.as === 'script'))
      ) {
        const offset = parser.startIndex + name.length + 1
        parts.push(chunk.slice(copied, offset), ` nonce="${nonce}"`)
        copied = offset
      }
    },
  })
  parser.end(chunk)
  parts.push(chunk.slice(copied))
  return parts.join('')
}

export default defineNitroPlugin(nitro => {
  nitro.hooks.hook('request', applyTransportSecurity)
  // Nuxt can return an HTML redirect before it builds the page head.
  nitro.hooks.hook('render:before', ({ event }) => {
    const origin = getRequestURL(event).origin
    const socketOrigin = (allowedOrigin(origin) ? origin : publicUrl).replace(/^http/, 'ws')
    const nonce = randomBytes(24).toString('base64')
    event.context.postroomScriptNonce = nonce
    setHeader(
      event,
      'Content-Security-Policy-Report-Only',
      [
        "default-src 'self'",
        `script-src 'nonce-${nonce}' 'strict-dynamic'`,
        "script-src-attr 'none'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        `connect-src 'self' ${socketOrigin}`,
        "worker-src 'self'",
        "manifest-src 'self'",
        // Event location maps embed one OpenStreetMap page. See app/components/CalendarEventMap.vue.
        "frame-src 'self' https://www.openstreetmap.org",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        'report-uri /api/csp-report',
      ].join('; '),
    )
    if (getCookie(event, 'imapmcp_session')) setHeader(event, 'Cache-Control', 'private, no-store')
  })
  nitro.hooks.hook('render:html', (html, { event }) => {
    const nonce: string = event.context.postroomScriptNonce
    html.head = html.head.map(chunk => nonceHeadTags(chunk, nonce))
    html.bodyAppend = html.bodyAppend.map(chunk => nonceHeadTags(chunk, nonce))
  })
})
