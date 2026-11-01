import { randomBytes } from 'node:crypto'
import { createError, deleteCookie, getCookie, getHeader, setCookie, type H3Event } from 'h3'
import { authDb, browserSessionToken, digest, type Account } from './accounts'
import { publicUrl } from './config'
const cookieName = 'imapmcp_session'
const standardLifetime = 12 * 3600000
const rememberedLifetime = 30 * 24 * 3600000
const rotationInterval = 24 * 3600000
const rotationGrace = 60000
const newToken = () => randomBytes(32).toString('base64url')
type SessionRow = {
  session_hash: string
  account_id: string
  email: string
  expires_at: number
  remembered: number
  name: string
  role: 'admin' | 'user'
  has_password: boolean
  mail_connected: boolean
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
      `SELECT s.token_hash AS session_hash,s.account_id,a.email,s.expires_at,
        COALESCE(b.remembered,0) AS remembered,a.name,a.role,a.password_hash IS NOT NULL AS has_password,
        a.server_key<>'' AS mail_connected,s.last_seen_at
       FROM sessions s JOIN accounts a ON a.id=s.account_id AND a.disabled_at IS NULL
       LEFT JOIN browser_sessions b ON b.session_hash=s.token_hash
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
  if (!row.last_seen_at || Date.now() - row.last_seen_at > 5 * 60_000) {
    void authDb()
      .prepare('UPDATE sessions SET last_seen_at=? WHERE token_hash=?')
      .run(Date.now(), row.session_hash)
      .catch(() => {})
  }
  return {
    accountId: row.account_id,
    email: row.email,
    name: row.name,
    role: row.role,
    hasPassword: !!row.has_password,
    mailConnected: !!row.mail_connected,
    expires_at: row.expires_at,
    remembered: !!row.remembered,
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
export async function createSession(event: H3Event, account: Account, remember = false) {
  const hash = digest(newToken())
  const now = Date.now()
  const token = browserSessionToken(hash, now)
  const expiresAt = now + (remember ? rememberedLifetime : standardLifetime)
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
        .prepare(
          'INSERT INTO browser_sessions(session_hash,current_hash,rotated_at,remembered) VALUES(?,?,?,?)',
        )
        .run(hash, digest(token), now, +remember)
    })
    .immediate()
  event.context.accountId = account.id
  event.context.sessionHash = hash
  writeCookie(event, token, expiresAt)
}
export async function renewSession(event: H3Event) {
  return await authDb()
    .transaction(async () => {
      const user = await requireSession(event)
      const hash = event.context.sessionHash as string
      const previous = getCookie(event, cookieName)!
      const now = Date.now()
      const token = browserSessionToken(hash, now)
      // Only the current token can rotate. Concurrent requests with its predecessor
      // keep working briefly and receive the same successor after a lost response.
      const result = await authDb()
        .prepare(
          `UPDATE browser_sessions SET previous_hash=current_hash,previous_expires_at=?,
        current_hash=?,rotated_at=? WHERE session_hash=? AND current_hash=? AND rotated_at<=?`,
        )
        .run(now + rotationGrace, digest(token), now, hash, digest(previous), now - rotationInterval)
      if (result.changes) {
        writeCookie(event, token, user.expires_at)
      } else {
        const rotated = (await authDb()
          .prepare(
            'SELECT rotated_at FROM browser_sessions WHERE session_hash=? AND previous_hash=? AND previous_expires_at>?',
          )
          .get(hash, digest(previous), now)) as {
          rotated_at: number
        } | null
        if (rotated) {
          writeCookie(event, browserSessionToken(hash, rotated.rotated_at), user.expires_at)
        }
      }
      return user
    })
    .immediate()
}

/** The account's signed-in browsers. Ids are derived, so the stored session identity never leaves the server. */
export const publicSessionId = (hash: string) => digest(`postroom:session-id:${hash}`).slice(0, 24)
export async function listSessions(accountId: string, currentHash?: string) {
  const rows = await authDb()
    .prepare(
      `SELECT s.token_hash,s.created_at,s.last_seen_at,s.expires_at,s.user_agent,COALESCE(b.remembered,0) AS remembered
    FROM sessions s LEFT JOIN browser_sessions b ON b.session_hash=s.token_hash
    WHERE s.account_id=? AND s.expires_at>? ORDER BY coalesce(s.last_seen_at,s.created_at,0) DESC`,
    )
    .all<{
      token_hash: string
      created_at: number | null
      last_seen_at: number | null
      expires_at: number
      user_agent: string
      remembered: number
    }>(accountId, Date.now())
  return rows.map(row => ({
    id: publicSessionId(row.token_hash),
    current: row.token_hash === currentHash,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    remembered: !!row.remembered,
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
