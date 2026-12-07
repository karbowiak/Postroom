import { withAccount } from './account-context'
import { mailAccountCount } from './mail-accounts'
import { randomBytes } from 'node:crypto'
import { createError, deleteCookie, getCookie, getHeader, setCookie, type H3Event } from 'h3'
import { authDb, browserSessionToken, digest, type Account } from './accounts'
import { publicUrl } from './config'
const cookieName = 'imapmcp_session'
const day = 86_400_000
const sessionLifetime = 365 * day
const renewalInterval = day
const rotationGrace = 60_000
const activityInterval = 5 * 60_000
const newToken = () => randomBytes(32).toString('base64url')
type SessionRow = {
  session_hash: string
  account_id: string
  email: string
  expires_at: number
  name: string
  role: 'admin' | 'user'
  last_seen_at: number | null
}
// The stable database identity never leaves the server. Cookies are separately
// hashed credentials, so rotation doesn't disconnect sockets or orphan devices.
async function sessionHash(token: string) {
  if (token.length > 256) return undefined
  const hash = digest(token)
  const row = (await authDb()
    .prepare(
      `SELECT session_hash FROM browser_sessions WHERE current_hash=?
       UNION ALL SELECT session_hash FROM browser_sessions WHERE previous_hash=? AND previous_expires_at>?
       UNION ALL SELECT token_hash AS session_hash FROM sessions
         WHERE token_hash=? AND NOT EXISTS(SELECT 1 FROM browser_sessions WHERE session_hash=token_hash)
       LIMIT 1`,
    )
    .get(hash, hash, Date.now(), hash)) as
    | {
        session_hash: string
      }
    | undefined
  return row?.session_hash
}
export async function sessionById(hash: string) {
  const row = (await authDb()
    .prepare(
      `SELECT s.token_hash AS session_hash,s.account_id,a.email,s.expires_at,a.name,a.role,s.last_seen_at
       FROM sessions s JOIN accounts a ON a.id=s.account_id AND a.disabled_at IS NULL
       WHERE s.token_hash=? AND s.expires_at>?`,
    )
    .get(hash, Date.now())) as SessionRow | null
  return row ?? undefined
}
export async function sessionByToken(token: string) {
  const hash = await sessionHash(token)
  return hash ? await sessionById(hash) : undefined
}
/** One authorization lookup for an account's socket fan-out, rather than one per tab. */
export async function sessionsByIds(hashes: string[]) {
  if (!hashes.length) return []
  return authDb()
    .prepare(
      `SELECT token_hash AS session_hash,account_id,expires_at FROM sessions
      WHERE token_hash IN (${hashes.map(() => '?').join(',')}) AND expires_at>?`,
    )
    .all<Pick<SessionRow, 'session_hash' | 'account_id' | 'expires_at'>>(...hashes, Date.now())
}
export async function session(event: H3Event) {
  const token = getCookie(event, cookieName)
  const row = token ? await sessionByToken(token) : undefined
  if (!row) return null
  event.context.accountId = row.account_id
  event.context.sessionHash = row.session_hash
  event.context.role = row.role
  // "Last active" for the sessions list, written at most every five minutes per session.
  const now = Date.now()
  if (row.last_seen_at === null || row.last_seen_at <= now - activityInterval) {
    void authDb()
      .prepare(
        'UPDATE sessions SET last_seen_at=? WHERE token_hash=? AND (last_seen_at IS NULL OR last_seen_at<=?)',
      )
      .run(now, row.session_hash, now - activityInterval)
      .catch(() => {})
  }
  return {
    accountId: row.account_id,
    email: row.email,
    name: row.name,
    role: row.role,
    mailConnected: (await withAccount(row.account_id, mailAccountCount)) > 0,
    expires_at: row.expires_at,
  }
}
export async function requireSession(event: H3Event) {
  const user = await session(event)
  if (!user) throw createError({ statusCode: 401, message: 'Sign in to continue' })
  return user
}
function writeCookie(event: H3Event, token: string, expiresAt: number) {
  setCookie(event, cookieName, token, {
    httpOnly: true,
    secure: publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/',
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
    expires: new Date(expiresAt),
  })
}
export async function revokeSession(event: H3Event) {
  const token = getCookie(event, cookieName)
  const hash = token ? await sessionHash(token) : undefined
  if (hash) {
    await authDb()
      .transaction(async () => {
        await authDb().prepare('DELETE FROM push_subscriptions WHERE session_hash=?').run(hash)
        await authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(hash)
      })
      .immediate()
  }
  deleteCookie(event, cookieName, { path: '/' })
}
export async function createSession(event: H3Event, account: Account) {
  const hash = digest(newToken())
  const now = Date.now()
  const token = browserSessionToken(hash, now)
  const expiresAt = now + sessionLifetime
  await authDb()
    .transaction(async () => {
      await revokeSession(event)
      await authDb()
        .prepare(
          'INSERT INTO sessions(token_hash,account_id,email,expires_at,created_at,last_seen_at,user_agent) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          hash,
          account.id,
          account.email,
          expiresAt,
          now,
          now,
          (getHeader(event, 'user-agent') || '').slice(0, 400),
        )
      await authDb()
        .prepare('INSERT INTO browser_sessions(session_hash,current_hash,rotated_at) VALUES(?,?,?)')
        .run(hash, digest(token), now)
    })
    .immediate()
  event.context.accountId = account.id
  event.context.sessionHash = hash
  writeCookie(event, token, expiresAt)
}
export async function renewSession(event: H3Event) {
  const user = await requireSession(event)
  const hash = event.context.sessionHash as string
  const presented = digest(getCookie(event, cookieName)!)
  const now = Date.now()
  const expiresAt = now + sessionLifetime
  const token = browserSessionToken(hash, now)
  // Extend and rotate in one statement. The expiry cutoff upgrades short sessions
  // on first use and prevents concurrent requests from extending a session twice.
  const result = await authDb()
    .prepare(
      `WITH extended AS (
         UPDATE sessions s SET expires_at=? WHERE s.token_hash=? AND s.expires_at>? AND s.expires_at<=?
         AND EXISTS (SELECT 1 FROM browser_sessions b WHERE b.session_hash=s.token_hash AND b.current_hash=?)
         RETURNING s.token_hash
       )
       UPDATE browser_sessions b SET previous_hash=b.current_hash,previous_expires_at=?,current_hash=?,rotated_at=?
       FROM extended e WHERE b.session_hash=e.token_hash`,
    )
    .run(
      expiresAt,
      hash,
      now,
      expiresAt - renewalInterval,
      presented,
      now + rotationGrace,
      digest(token),
      now,
    )
  if (result.changes) {
    writeCookie(event, token, expiresAt)
    return { ...user, expires_at: expiresAt }
  }
  // Concurrent requests using the predecessor receive the same cookie and expiry.
  const rotated = await authDb()
    .prepare(
      `SELECT b.rotated_at,s.expires_at FROM browser_sessions b JOIN sessions s ON s.token_hash=b.session_hash
       WHERE b.session_hash=? AND b.previous_hash=? AND b.previous_expires_at>? AND s.expires_at>?`,
    )
    .get<{ rotated_at: number; expires_at: number }>(hash, presented, now, now)
  if (!rotated) return user
  writeCookie(event, browserSessionToken(hash, rotated.rotated_at), rotated.expires_at)
  return { ...user, expires_at: rotated.expires_at }
}

/** The account's signed-in browsers. Ids are derived, so the stored session identity never leaves the server. */
export const publicSessionId = (hash: string) => digest(`postroom:session-id:${hash}`).slice(0, 24)
export async function listSessions(accountId: string, currentHash?: string) {
  const rows = await authDb()
    .prepare(
      `SELECT token_hash,created_at,last_seen_at,expires_at,user_agent FROM sessions
       WHERE account_id=? AND expires_at>? ORDER BY coalesce(last_seen_at,created_at,0) DESC`,
    )
    .all<{
      token_hash: string
      created_at: number | null
      last_seen_at: number | null
      expires_at: number
      user_agent: string
    }>(accountId, Date.now())
  return rows.map(row => ({
    id: publicSessionId(row.token_hash),
    current: row.token_hash === currentHash,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  }))
}
/** Signs out one of the account's sessions, or all but `keepHash`. Live sockets close with them. */
export async function endSessions(accountId: string, which: { id?: string; keepHash?: string }) {
  const rows = await authDb()
    .prepare('SELECT token_hash FROM sessions WHERE account_id=?')
    .all<{ token_hash: string }>(accountId)
  const doomed = rows
    .map(row => row.token_hash)
    .filter(hash => (which.id ? publicSessionId(hash) === which.id : hash !== which.keepHash))
  for (const hash of doomed) {
    await authDb().prepare('DELETE FROM push_subscriptions WHERE session_hash=?').run(hash)
    await authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(hash)
  }
  return doomed.length
}
