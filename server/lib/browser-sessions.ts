import { randomBytes } from 'node:crypto'
import { createError, deleteCookie, getCookie, setCookie, type H3Event } from 'h3'
import { authDb, browserSessionToken, digest, type Account } from './accounts'
import { publicUrl } from './config'

const cookieName = 'imapmcp_session'
const standardLifetime = 12 * 3600_000
const rememberedLifetime = 30 * 24 * 3600_000
const rotationInterval = 24 * 3600_000
const rotationGrace = 60_000
const newToken = () => randomBytes(32).toString('base64url')
type SessionRow = {
  session_hash: string
  account_id: string
  email: string
  expires_at: number
  remembered: number
}

// The stable database identity never leaves the server. Cookies are separately
// hashed credentials, so rotation doesn't disconnect sockets or orphan devices.
function sessionHash(token: string) {
  if (token.length > 256) return undefined
  const hash = digest(token)
  const row = authDb()
    .prepare(
      `SELECT session_hash FROM browser_sessions WHERE current_hash=?
       UNION ALL SELECT session_hash FROM browser_sessions WHERE previous_hash=? AND previous_expires_at>?
       UNION ALL SELECT token_hash AS session_hash FROM sessions
         WHERE token_hash=? AND NOT EXISTS(SELECT 1 FROM browser_sessions WHERE session_hash=token_hash)
       LIMIT 1`,
    )
    .get(hash, hash, Date.now(), hash) as { session_hash: string } | undefined
  return row?.session_hash
}

export function sessionById(hash: string) {
  const row = authDb()
    .prepare(
      `SELECT s.token_hash AS session_hash,s.account_id,s.email,s.expires_at,
        COALESCE(b.remembered,0) AS remembered
       FROM sessions s LEFT JOIN browser_sessions b ON b.session_hash=s.token_hash
       WHERE s.token_hash=? AND s.expires_at>?`,
    )
    .get(hash, Date.now()) as SessionRow | null
  return row ?? undefined
}

export function sessionByToken(token: string) {
  const hash = sessionHash(token)
  return hash ? sessionById(hash) : undefined
}

export function session(event: H3Event) {
  const token = getCookie(event, cookieName)
  const row = token ? sessionByToken(token) : undefined
  if (!row) return null
  event.context.accountId = row.account_id
  event.context.sessionHash = row.session_hash
  return {
    accountId: row.account_id,
    email: row.email,
    expires_at: row.expires_at,
    remembered: !!row.remembered,
  }
}

export function requireSession(event: H3Event) {
  const user = session(event)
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

export function revokeSession(event: H3Event) {
  const token = getCookie(event, cookieName)
  const hash = token ? sessionHash(token) : undefined
  if (hash) {
    authDb()
      .transaction(() => {
        authDb().prepare('DELETE FROM push_subscriptions WHERE session_hash=?').run(hash)
        authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(hash)
      })
      .immediate()
  }
  deleteCookie(event, cookieName, { path: '/' })
}

export function createSession(event: H3Event, account: Account, remember = false) {
  const hash = digest(newToken())
  const now = Date.now()
  const token = browserSessionToken(hash, now)
  const expiresAt = now + (remember ? rememberedLifetime : standardLifetime)
  authDb()
    .transaction(() => {
      revokeSession(event)
      authDb().prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(hash, account.id, account.email, expiresAt)
      authDb()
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

export function renewSession(event: H3Event) {
  return authDb()
    .transaction(() => {
      const user = requireSession(event)
      const hash = event.context.sessionHash as string
      const previous = getCookie(event, cookieName)!
      const now = Date.now()
      const token = browserSessionToken(hash, now)
      // Only the current token can rotate. Concurrent requests with its predecessor
      // keep working briefly and receive the same successor after a lost response.
      const result = authDb()
        .prepare(
          `UPDATE browser_sessions SET previous_hash=current_hash,previous_expires_at=?,
        current_hash=?,rotated_at=? WHERE session_hash=? AND current_hash=? AND rotated_at<=?`,
        )
        .run(now + rotationGrace, digest(token), now, hash, digest(previous), now - rotationInterval)
      if (result.changes) {
        writeCookie(event, token, user.expires_at)
      } else {
        const rotated = authDb()
          .prepare(
            'SELECT rotated_at FROM browser_sessions WHERE session_hash=? AND previous_hash=? AND previous_expires_at>?',
          )
          .get(hash, digest(previous), now) as { rotated_at: number } | null
        if (rotated) {
          writeCookie(event, browserSessionToken(hash, rotated.rotated_at), user.expires_at)
        }
      }
      return user
    })
    .immediate()
}
