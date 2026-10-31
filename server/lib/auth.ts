import { randomBytes } from 'node:crypto'
import { createError, getCookie, setCookie, getHeader, getRequestIP, type H3Event } from 'h3'
import { config, publicUrl } from './config'
import { authDb, digest, type Account } from './accounts'

export const randomToken = () => randomBytes(32).toString('base64url')
export function sessionByToken(token: string) {
  return authDb()
    .prepare('SELECT account_id,email,expires_at FROM sessions WHERE token_hash=? AND expires_at>?')
    .get(digest(token), Date.now()) as { account_id: string; email: string; expires_at: number } | undefined
}
export function session(event: H3Event) {
  const token = getCookie(event, 'imapmcp_session')
  const row = token ? sessionByToken(token) : undefined
  if (!row) return null
  event.context.accountId = row.account_id
  return { accountId: row.account_id, email: row.email, expires_at: row.expires_at }
}
export function requireSession(event: H3Event) {
  const user = session(event)
  if (!user) throw createError({ statusCode: 401, message: 'Sign in to continue' })
  return user
}
export function createSession(event: H3Event, account: Account) {
  const previous = getCookie(event, 'imapmcp_session')
  if (previous) authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(previous))
  const token = randomToken()
  const maxAge = 12 * 3600
  authDb()
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(digest(token), account.id, account.email, Date.now() + maxAge * 1000)
  event.context.accountId = account.id
  setCookie(event, 'imapmcp_session', token, {
    httpOnly: true,
    secure: publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/',
    maxAge,
  })
}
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
export function rateLimit(event: H3Event, namespace: string, max: number, interval = 900_000) {
  const ip = getRequestIP(event, { xForwardedFor: config.TRUST_PROXY === 'true' }) || 'local'
  const key = digest(`${namespace}:${ip}`)
  const now = Date.now()
  authDb()
    .prepare(
      `INSERT INTO login_attempts(key,count,resets_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
    count=CASE WHEN resets_at<? THEN 1 ELSE count+1 END,resets_at=CASE WHEN resets_at<? THEN excluded.resets_at ELSE resets_at END`,
    )
    .run(key, now + interval, now, now)
  if (
    (authDb().prepare('SELECT count FROM login_attempts WHERE key=?').get(key) as { count: number }).count >
    max
  ) {
    throw createError({ statusCode: 429, message: 'Too many attempts. Try again later.' })
  }
}
export function bearerIdentity(event: H3Event) {
  const header = getHeader(event, 'authorization') || ''
  if (!header.startsWith('Bearer ') || header.length > 4096) return false
  const tokenHash = digest(header.slice(7))
  const row = (authDb()
    .prepare('SELECT account_id,scopes FROM api_tokens WHERE token_hash=?')
    .get(tokenHash) ||
    authDb()
      .prepare(
        "SELECT account_id,scopes FROM oauth_tokens WHERE token_hash=? AND kind='access' AND resource=? AND expires_at>?",
      )
      .get(tokenHash, `${publicUrl}/mcp`, Date.now())) as { account_id: string; scopes: string } | undefined
  if (!row) return false
  event.context.accountId = row.account_id
  event.context.mcpScopes = row.scopes.split(/\s+/)
  return true
}
