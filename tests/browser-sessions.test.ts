import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { H3Event } from 'h3'
import { authDb, digest, registerAccount } from '../server/lib/accounts'
import {
  createSession,
  renewSession,
  revokeSession,
  session,
  sessionByToken,
} from '../server/lib/browser-sessions'
import { socketOpen, socketMessage, stopSocketHub } from '../server/lib/live-socket'

const hour = 3600_000
const day = 24 * hour
const account = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'sessions@example.test',
  password: '',
})
const other = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'other-sessions@example.test',
  password: '',
})
const now = Date.UTC(2026, 9, 31, 10)
function event(token?: string) {
  return new H3Event(
    new Request('http://localhost:3010/api/auth/renew', {
      headers: { Origin: 'http://localhost:3010', ...(token ? { Cookie: `imapmcp_session=${token}` } : {}) },
    }),
  )
}
function cookie(request: H3Event) {
  const header = request.res.headers.get('set-cookie') || ''
  return { header, token: header.match(/imapmcp_session=([^;]+)/)?.[1] || '' }
}
function login(remember = false) {
  const request = event()
  createSession(request, account, remember)
  return cookie(request)
}
function device(id: string, sessionHash: string, accountId = account.id) {
  authDb()
    .prepare(
      'INSERT INTO push_subscriptions(id,account_id,session_hash,subscription,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    )
    .run(id, accountId, sessionHash, '{}', now, now)
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  authDb().prepare('DELETE FROM sessions WHERE account_id IN (?,?)').run(account.id, other.id)
  authDb().prepare('DELETE FROM push_subscriptions WHERE account_id IN (?,?)').run(account.id, other.id)
})
afterEach(() => {
  stopSocketHub()
  vi.useRealTimers()
})

describe('Browser session lifetime and rotation', () => {
  it('keeps the default 12-hour expiry and secure cookie attributes', () => {
    const { token, header } = login()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Lax')
    expect(header).toContain('Path=/')
    expect(header).toContain('Max-Age=43200')
    expect(session(event(token))).toEqual({
      accountId: account.id,
      email: account.email,
      expires_at: now + 12 * hour,
      remembered: false,
    })
    vi.setSystemTime(now + 12 * hour)
    expect(sessionByToken(token)).toBeUndefined()
  })

  it('remembers a browser for 30 days, including after overnight inactivity', () => {
    const { token, header } = login(true)
    expect(header).toContain('Max-Age=2592000')
    vi.setSystemTime(now + 14 * hour)
    expect(renewSession(event(token))).toMatchObject({ remembered: true, expires_at: now + 30 * day })
    vi.setSystemTime(now + 30 * day)
    expect(() => renewSession(event(token))).toThrow('Sign in')
  })

  it('stores only token hashes and never accepts the stable identity as a cookie', () => {
    const { token } = login(true)
    const row = sessionByToken(token)!
    expect(row.session_hash).not.toBe(digest(token))
    expect(sessionByToken(row.session_hash)).toBeUndefined()
    const stored = authDb()
      .prepare('SELECT * FROM browser_sessions WHERE session_hash=?')
      .get(row.session_hash)
    expect(JSON.stringify(stored)).not.toContain(token)
    expect(stored).toMatchObject({ current_hash: digest(token), remembered: 1 })
  })

  it('rotates daily, tolerates concurrent requests and rejects the old token after the overlap', () => {
    const { token } = login(true)
    vi.setSystemTime(now + day)
    const first = event(token)
    expect(renewSession(first).expires_at).toBe(now + 30 * day)
    const rotated = cookie(first)
    expect(rotated.token).not.toBe(token)
    expect(rotated.header).toContain('Max-Age=2505600')
    const concurrent = event(token)
    expect(renewSession(concurrent).accountId).toBe(account.id)
    expect(cookie(concurrent).token).toBe(rotated.token)
    expect(sessionByToken(rotated.token)).toMatchObject({ account_id: account.id })
    vi.setSystemTime(now + day + 60_000)
    expect(sessionByToken(token)).toBeUndefined()
    expect(() => renewSession(event(token))).toThrow('Sign in')
    expect(sessionByToken(rotated.token)).toBeDefined()
  })

  it('does not reset the absolute deadline through repeated renewal', () => {
    let { token } = login(true)
    for (let elapsed = 1; elapsed < 30; elapsed++) {
      vi.setSystemTime(now + elapsed * day)
      const request = event(token)
      expect(renewSession(request).expires_at).toBe(now + 30 * day)
      token = cookie(request).token
    }
    vi.setSystemTime(now + 30 * day)
    expect(() => renewSession(event(token))).toThrow('Sign in')
  })

  it('retains existing sessions and their original expiry without upgrading them', () => {
    authDb()
      .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
      .run(digest('legacy-token'), account.id, account.email, now + hour)
    expect(renewSession(event('legacy-token'))).toMatchObject({ remembered: false, expires_at: now + hour })
    vi.setSystemTime(now + hour)
    expect(sessionByToken('legacy-token')).toBeUndefined()
  })

  it('keeps open sockets working after rotation and revokes them on sign-out', () => {
    const { token } = login(true)
    const sent: unknown[] = []
    const closed: number[] = []
    const peer = {
      id: 'rotating-session',
      request: new Request('http://localhost:3010/live', { headers: event(token).req.headers }),
      context: {},
      send: (value: unknown) => {
        sent.push(value)
      },
      close: (code?: number) => {
        closed.push(code!)
      },
    }
    socketOpen(peer)
    vi.setSystemTime(now + day)
    const renewal = event(token)
    renewSession(renewal)
    vi.setSystemTime(now + day + 60_000)
    socketMessage(peer, { text: () => '{"type":"ping"}' })
    expect(sent).toContainEqual({ type: 'pong' })
    expect(closed).toEqual([])
    revokeSession(event(cookie(renewal).token))
    socketMessage(peer, { text: () => '{"type":"ping"}' })
    expect(closed).toContain(4401)
  })

  it('revokes rotated tokens and only the signed-out browser device', () => {
    const first = login(true)
    const second = login(true)
    const otherEvent = event()
    createSession(otherEvent, other, true)
    device('first-device', sessionByToken(first.token)!.session_hash)
    device('second-device', sessionByToken(second.token)!.session_hash)
    device('other-device', sessionByToken(cookie(otherEvent).token)!.session_hash, other.id)
    vi.setSystemTime(now + day)
    const renewal = event(first.token)
    renewSession(renewal)
    const logout = event(first.token)
    revokeSession(logout)
    expect(cookie(logout).header).toContain('Max-Age=0')
    expect(sessionByToken(first.token)).toBeUndefined()
    expect(sessionByToken(cookie(renewal).token)).toBeUndefined()
    expect(sessionByToken(second.token)).toBeDefined()
    expect(sessionByToken(cookie(otherEvent).token)).toBeDefined()
    expect(authDb().prepare('SELECT id FROM push_subscriptions ORDER BY id').all()).toEqual([
      { id: 'other-device' },
      { id: 'second-device' },
    ])
  })

  it('can sign out and remove device credentials even after the session expired', () => {
    const { token } = login()
    device('expired-device', sessionByToken(token)!.session_hash)
    vi.setSystemTime(now + day)
    revokeSession(event(token))
    expect(authDb().prepare('SELECT 1 FROM sessions WHERE account_id=?').get(account.id)).toBeNull()
    expect(authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get('expired-device')).toBeNull()
  })

  it('replaces the previous browser session when signing in again', () => {
    const { token } = login(true)
    const request = event(token)
    createSession(request, other)
    expect(sessionByToken(token)).toBeUndefined()
    expect(session(event(cookie(request).token))).toMatchObject({ accountId: other.id, remembered: false })
    expect(authDb().pragma('foreign_key_check')).toEqual([])
  })
})
