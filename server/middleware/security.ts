import { defineEventHandler, setHeaders, createError, type H3Event } from 'h3'
import { requireSession, requireOrigin } from '../lib/auth'
import { publicUrl } from '../lib/config'
import { databaseReady } from '../lib/database-ready'
/** Sign-in steps reachable without a session. */
const publicAuthPaths = [
  '/api/auth/login',
  '/api/auth/second-factor',
  '/api/auth/register',
  '/api/auth/reset',
  '/api/auth/invite',
  '/api/auth/passkey/options',
  '/api/auth/passkey/verify',
  '/api/auth/logout',
  '/api/auth/session',
  '/api/auth/options',
]
// Read the deployment origin at runtime. The Nitro request hook also covers production static files.
export function applyTransportSecurity(event: H3Event) {
  if (publicUrl.startsWith('https:')) setHeaders(event, { 'Strict-Transport-Security': 'max-age=31536000' })
}
export default defineEventHandler(async event => {
  if (/^\/(api|oauth|mcp|\.well-known)(\/|$)/.test(event.path)) {
    setHeaders(event, { 'Cache-Control': 'no-store' })
  }
  if (event.path.startsWith('/_nitro')) throw createError({ statusCode: 404 })
  // Requests arriving while the server upgrades the database wait for it, rather than failing.
  if (/^\/(api|oauth|mcp)(\/|$)/.test(event.path)) await databaseReady
  if (!event.path.startsWith('/api/')) return
  setHeaders(event, { 'Cross-Origin-Resource-Policy': 'same-origin' })
  // Browsers also report violations on the sign-in page. The handler limits the size, rate and media type.
  if (event.method === 'POST' && event.path === '/api/csp-report') return
  // Nuxt Icon's public static collection route contains no account data.
  if (event.method === 'GET' && event.path.startsWith('/api/_nuxt_icon/')) return
  if (!['GET', 'HEAD', 'OPTIONS'].includes(event.method)) requireOrigin(event)
  const path = event.path.split('?')[0]!
  // The mail document authenticates its one-use ticket, including credentialless navigations.
  if (event.method === 'GET' && /^\/api\/mail\/[1-9]\d*\/frame$/.test(path)) return
  if (!publicAuthPaths.includes(path)) await requireSession(event)
  // Administration needs an active admin; the session lookup already refused disabled accounts.
  if (path.startsWith('/api/admin/') && event.context.role !== 'admin') {
    throw createError({ statusCode: 403, message: 'Administrators only.' })
  }
})
