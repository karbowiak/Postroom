import { randomBytes } from 'node:crypto'
import { createError, getHeader, getRequestIP, type H3Event } from 'h3'
import { config, publicUrl } from './config'
import { authDb, digest } from './accounts'
import { mcpAccessOff } from './mcp-access'
import { noteMcpOAuthClient } from './mcp-http-log'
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
  if (header.length > 4096) return false
  const token = /^Bearer +([^ ]+)$/i.exec(header)?.[1]
  if (!token) return false
  const tokenHash = digest(token)
  // Disabled accounts lose API and OAuth access along with their sessions.
  type Identity = { account_id: string; scopes: string; mcp_enabled: boolean; client_id: string | null }
  const account = 'JOIN accounts a ON a.id=t.account_id AND a.disabled_at IS NULL'
  const row =
    (await authDb()
      .prepare(
        `SELECT account_id,scopes,mcp_enabled,NULL AS client_id FROM api_tokens t ${account} WHERE token_hash=?`,
      )
      .get<Identity>(tokenHash)) ??
    (await authDb()
      .prepare(
        `SELECT account_id,scopes,mcp_enabled,client_id FROM oauth_tokens t ${account}
         WHERE token_hash=? AND kind='access' AND resource=? AND expires_at>?`,
      )
      .get<Identity>(tokenHash, `${publicUrl}/mcp`, Date.now()))
  if (!row) return false
  noteMcpOAuthClient(event, row.client_id)
  if (!row.mcp_enabled) throw createError({ statusCode: 403, message: mcpAccessOff })
  event.context.accountId = row.account_id
  event.context.mcpScopes = row.scopes.split(/\s+/)
  return true
}
