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

type BearerIdentity = {
  account_id: string
  scopes: string
  mcp_enabled: boolean
  client_id: string | null
  grant_id: string | null
  last_used_at: number | null
}

async function recordBearerUse(tokenHash: string, identity: BearerIdentity, now: number) {
  // Keep write traffic bounded for clients that make several calls within a minute.
  const cutoff = now - 60_000
  if (identity.last_used_at !== null && identity.last_used_at >= cutoff) return
  if (identity.grant_id) {
    // The refresh row outlives the access token and keeps the grant's last use until rotation.
    await authDb()
      .prepare(
        `UPDATE oauth_tokens SET last_used_at=? WHERE account_id=? AND grant_id=? AND kind='refresh'
         AND (last_used_at IS NULL OR last_used_at<?)`,
      )
      .run(now, identity.account_id, identity.grant_id, cutoff)
  } else {
    await authDb()
      .prepare(
        'UPDATE api_tokens SET last_used_at=? WHERE token_hash=? AND account_id=? AND (last_used_at IS NULL OR last_used_at<?)',
      )
      .run(now, tokenHash, identity.account_id, cutoff)
  }
}

export async function bearerIdentity(event: H3Event) {
  const header = getHeader(event, 'authorization') || ''
  if (header.length > 4096) return false
  const token = /^Bearer +([^ ]+)$/i.exec(header)?.[1]
  if (!token) return false
  const tokenHash = digest(token)
  const now = Date.now()
  // Disabled accounts lose API and OAuth access along with their sessions.
  const account = 'JOIN accounts a ON a.id=t.account_id AND a.disabled_at IS NULL'
  const row =
    (await authDb()
      .prepare(
        `SELECT t.account_id,t.scopes,a.mcp_enabled,t.last_used_at,NULL AS client_id,NULL AS grant_id
         FROM api_tokens t ${account} WHERE t.token_hash=?`,
      )
      .get<BearerIdentity>(tokenHash)) ??
    (await authDb()
      .prepare(
        `SELECT t.account_id,t.scopes,a.mcp_enabled,t.client_id,t.grant_id,r.last_used_at
         FROM oauth_tokens t ${account}
         LEFT JOIN oauth_tokens r ON r.account_id=t.account_id AND r.grant_id=t.grant_id AND r.kind='refresh'
         WHERE t.token_hash=? AND t.kind='access' AND t.resource=? AND t.expires_at>?`,
      )
      .get<BearerIdentity>(tokenHash, `${publicUrl}/mcp`, now))
  if (!row) return false
  noteMcpOAuthClient(event, row.client_id)
  if (!row.mcp_enabled) throw createError({ statusCode: 403, message: mcpAccessOff })
  await recordBearerUse(tokenHash, row, now)
  event.context.accountId = row.account_id
  event.context.mcpScopes = row.scopes.split(/\s+/)
  return true
}
