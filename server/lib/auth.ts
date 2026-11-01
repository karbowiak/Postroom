import { randomBytes } from 'node:crypto'
import { createError, getHeader, getRequestIP, type H3Event } from 'h3'
import { config, publicUrl } from './config'
import { authDb, digest } from './accounts'
export { createSession, requireSession, session, sessionByToken } from './browser-sessions'
export const randomToken = () => randomBytes(32).toString('base64url')
export function allowedOrigin(origin: string | null | undefined) {
  const allowed = new Set([new URL(publicUrl).origin])
  if (new URL(publicUrl).hostname === 'localhost') {
    allowed.add(new URL(publicUrl).origin.replace('localhost', '127.0.0.1'))
  }
  return !!origin && allowed.has(origin)
}
export function requireOrigin(event: H3Event) {
  if (!allowedOrigin(getHeader(event, 'origin'))) {
    throw createError({ statusCode: 403, message: 'Request origin is not allowed' })
  }
}
export async function rateLimit(event: H3Event, namespace: string, max: number, interval = 900000) {
  const ip = getRequestIP(event, { xForwardedFor: config.TRUST_PROXY === 'true' }) || 'local'
  const key = digest(`${namespace}:${ip}`)
  const now = Date.now()
  await authDb()
    .prepare(
      `INSERT INTO login_attempts AS attempt(key,count,resets_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
    count=CASE WHEN attempt.resets_at<? THEN 1 ELSE attempt.count+1 END,resets_at=CASE WHEN attempt.resets_at<? THEN excluded.resets_at ELSE attempt.resets_at END`,
    )
    .run(key, now + interval, now, now)
  if (
    (
      (await authDb().prepare('SELECT count FROM login_attempts WHERE key=?').get(key)) as {
        count: number
      }
    ).count > max
  ) {
    throw createError({ statusCode: 429, message: 'Too many attempts. Try again later.' })
  }
}
export async function bearerIdentity(event: H3Event) {
  const header = getHeader(event, 'authorization') || ''
  if (!header.startsWith('Bearer ') || header.length > 4096) return false
  const tokenHash = digest(header.slice(7))
  // Disabled accounts lose API and OAuth access along with their sessions.
  const active = 'AND EXISTS(SELECT 1 FROM accounts a WHERE a.id=account_id AND a.disabled_at IS NULL)'
  const row = ((await authDb()
    .prepare(`SELECT account_id,scopes FROM api_tokens WHERE token_hash=? ${active}`)
    .get(tokenHash)) ||
    (await authDb()
      .prepare(
        `SELECT account_id,scopes FROM oauth_tokens WHERE token_hash=? AND kind='access' AND resource=? AND expires_at>? ${active}`,
      )
      .get(tokenHash, `${publicUrl}/mcp`, Date.now()))) as
    | {
        account_id: string
        scopes: string
      }
    | undefined
  if (!row) return false
  event.context.accountId = row.account_id
  event.context.mcpScopes = row.scopes.split(/\s+/)
  return true
}
