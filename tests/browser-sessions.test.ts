import { createMailAccount, deleteMailAccount } from '../server/lib/mail-accounts'
import { accountProfile, listUsers } from '../server/lib/users'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { H3Event } from 'h3'
import { requestEvent, responseHeader } from './helpers/http'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import {
  createSession,
  listSessions,
  renewSession,
  revokeSession,
  session,
  sessionByToken,
} from '../server/lib/browser-sessions'
import { socketOpen, socketMessage, stopSocketHub } from '../server/lib/live-socket'
const hour = 3600000
const day = 24 * hour
const lifetime = 365 * day
const overlap = 60_000
const userAgent = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'
const account = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'sessions@example.test',
  password: '',
})
const other = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'other-sessions@example.test',
  password: '',
})
const now = Date.UTC(2026, 9, 31, 10)
function event(token?: string) {
  return requestEvent(
    new Request('http://localhost:3010/api/auth/renew', {
      headers: {
        Origin: 'http://localhost:3010',
        'User-Agent': userAgent,
        ...(token ? { Cookie: `imapmcp_session=${token}` } : {}),
      },
    }),
  )
}
function cookie(request: H3Event) {
  const header = responseHeader(request, 'set-cookie')
  return { header, token: header.match(/imapmcp_session=([^;]+)/)?.[1] || '' }
}
async function login() {
  const request = event()
  await createSession(request, account)
  return cookie(request)
}
async function device(id: string, sessionHash: string, accountId = account.id) {
  await authDb()
    .prepare(
      'INSERT INTO push_subscriptions(id,account_id,session_hash,subscription,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    )
    .run(id, accountId, sessionHash, '{}', now, now)
}
beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  await authDb().prepare('DELETE FROM sessions WHERE account_id IN (?,?)').run(account.id, other.id)
  await authDb().prepare('DELETE FROM push_subscriptions WHERE account_id IN (?,?)').run(account.id, other.id)
})
afterEach(() => {
  stopSocketHub()
  vi.useRealTimers()
})
describe('Browser session lifetime and rotation', () => {
  it('issues a persistent 365-day cookie and lists the device and last use', async () => {
    const { token, header } = await login()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Lax')
    expect(header).toContain('Path=/')
    expect(header).toContain('Max-Age=31536000')
    expect(header).toContain(`Expires=${new Date(now + lifetime).toUTCString()}`)
    expect(await session(event(token))).toEqual({
      accountId: account.id,
      email: account.email,
      name: '',
      role: 'user',
      mailConnected: false,
      expires_at: now + lifetime,
    })
    expect(await listSessions(account.id, (await sessionByToken(token))!.session_hash)).toEqual([
      expect.objectContaining({ current: true, userAgent, lastSeenAt: now, expiresAt: now + lifetime }),
    ])
  })
  it('updates the session, profile and administrator badge when a user connects or removes mail', async () => {
    const { token } = await login()
    const assertConnected = async (value: boolean) => {
      expect((await session(event(token)))?.mailConnected).toBe(value)
      expect((await accountProfile(account.id)).mailConnected).toBe(value)
      const users = await listUsers()
      expect(users.find(row => row.id === account.id)?.mail_connected).toBe(value)
      expect(users.find(row => row.id === other.id)?.mail_connected).toBe(false)
    }
    await assertConnected(false)
    const mail = await account.run(() =>
      createMailAccount({
        label: '',
        email: account.email,
        host: 'mail.example.test',
        port: 993,
        security: 'tls',
        user: account.email,
        password: 'fixture',
      }),
    )
    await assertConnected(true)
    await account.run(() => deleteMailAccount(mail.id))
    await assertConnected(false)
  })
  it('stores only token hashes and never accepts the stable identity as a cookie', async () => {
    const { token } = await login()
    const row = (await sessionByToken(token))!
    expect(row.session_hash).not.toBe(digest(token))
    expect(await sessionByToken(row.session_hash)).toBeUndefined()
    const stored = await authDb()
      .prepare('SELECT * FROM browser_sessions WHERE session_hash=?')
      .get(row.session_hash)
    expect(JSON.stringify(stored)).not.toContain(token)
    expect(stored).toMatchObject({ current_hash: digest(token) })
  })
  it('extends the database and cookie expiry once for concurrent requests at the daily boundary', async () => {
    const { token } = await login()
    const hash = (await sessionByToken(token))!.session_hash
    vi.setSystemTime(now + day)
    const requests = [event(token), event(token)]
    const results = await Promise.all(requests.map(renewSession))
    expect(results.map(user => user.expires_at)).toEqual([now + day + lifetime, now + day + lifetime])
    const rotated = cookie(requests[0]!)
    expect(rotated.token).not.toBe(token)
    expect(rotated.header).toContain('Max-Age=31536000')
    expect(cookie(requests[1]!)).toEqual(rotated)
    expect(await sessionByToken(rotated.token)).toMatchObject({
      session_hash: hash,
      expires_at: now + day + lifetime,
    })
    vi.setSystemTime(now + day + overlap)
    expect(await sessionByToken(token)).toBeUndefined()
    await expect(async () => await renewSession(event(token))).rejects.toThrow('Sign in')
    expect(await sessionByToken(rotated.token)).toBeDefined()
  })
  it('does not write a renewal before the next 24-hour boundary', async () => {
    const { token } = await login()
    const hash = (await sessionByToken(token))!.session_hash
    const rotation = authDb().prepare(
      'SELECT xmin::text AS version FROM browser_sessions WHERE session_hash=?',
    )
    const before = await rotation.get(hash)
    for (const elapsed of [hour, day / 2, day - 1]) {
      vi.setSystemTime(now + elapsed)
      const request = event(token)
      expect((await renewSession(request)).expires_at).toBe(now + lifetime)
      expect(cookie(request).header).toBe('')
    }
    expect(await rotation.get(hash)).toEqual(before)
  })
  it('expires exactly at the sliding deadline and refuses to revive an expired session', async () => {
    const { token } = await login()
    const renewal = event(token)
    vi.setSystemTime(now + 30 * day)
    const expiry = (await renewSession(renewal)).expires_at
    const renewed = cookie(renewal).token
    expect(expiry).toBe(now + 30 * day + lifetime)
    vi.setSystemTime(expiry - 1)
    expect(await sessionByToken(renewed)).toBeDefined()
    vi.setSystemTime(expiry)
    expect(await sessionByToken(renewed)).toBeUndefined()
    await expect(renewSession(event(renewed))).rejects.toThrow('Sign in')
  })
  it.each([12 * hour, 30 * day])(
    'upgrades a valid existing rotating session with a %i ms lifetime',
    async oldLifetime => {
      const { token } = await login()
      const hash = (await sessionByToken(token))!.session_hash
      await authDb()
        .prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?')
        .run(now + oldLifetime, hash)
      vi.setSystemTime(now + hour)
      expect(await sessionByToken(token)).toMatchObject({ expires_at: now + oldLifetime })
      const request = event(token)
      expect((await renewSession(request)).expires_at).toBe(now + hour + lifetime)
      expect(cookie(request).header).toContain('Max-Age=31536000')
    },
  )
  it('retains the original expiry for sessions from before token rotation', async () => {
    await authDb()
      .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
      .run(digest('legacy-token'), account.id, account.email, now + hour)
    const request = event('legacy-token')
    expect((await renewSession(request)).expires_at).toBe(now + hour)
    expect(cookie(request).header).toBe('')
    vi.setSystemTime(now + hour)
    expect(await sessionByToken('legacy-token')).toBeUndefined()
  })
  it('keeps open sockets working after rotation and revokes them on sign-out', async () => {
    const { token } = await login()
    const sent: unknown[] = []
    const closed: number[] = []
    const peer = {
      id: 'rotating-session',
      request: new Request('http://localhost:3010/live', {
        headers: { Cookie: `imapmcp_session=${token}`, Origin: 'http://localhost:3010' },
      }),
      context: {},
      send: (value: unknown) => {
        sent.push(value)
      },
      close: (code?: number) => {
        closed.push(code!)
      },
    }
    await socketOpen(peer)
    vi.setSystemTime(now + day)
    const renewal = event(token)
    await renewSession(renewal)
    vi.setSystemTime(now + day + 60000)
    await socketMessage(peer, { text: () => '{"type":"ping"}' })
    expect(sent).toContainEqual({ type: 'pong' })
    expect(closed).toEqual([])
    await revokeSession(event(cookie(renewal).token))
    await socketMessage(peer, { text: () => '{"type":"ping"}' })
    expect(closed).toContain(4401)
  })
  it('revokes rotated tokens and only the signed-out browser device', async () => {
    const first = await login()
    const second = await login()
    const otherEvent = event()
    await createSession(otherEvent, other)
    await device('first-device', (await sessionByToken(first.token))!.session_hash)
    await device('second-device', (await sessionByToken(second.token))!.session_hash)
    await device('other-device', (await sessionByToken(cookie(otherEvent).token))!.session_hash, other.id)
    vi.setSystemTime(now + day)
    const renewal = event(first.token)
    await renewSession(renewal)
    const logout = event(first.token)
    await revokeSession(logout)
    expect(cookie(logout).header).toContain('Max-Age=0')
    expect(await sessionByToken(first.token)).toBeUndefined()
    expect(await sessionByToken(cookie(renewal).token)).toBeUndefined()
    expect(await sessionByToken(second.token)).toBeDefined()
    expect(await sessionByToken(cookie(otherEvent).token)).toBeDefined()
    expect(await authDb().prepare('SELECT id FROM push_subscriptions ORDER BY id').all()).toEqual([
      { id: 'other-device' },
      { id: 'second-device' },
    ])
  })
  it('can sign out and remove device credentials even after the session expired', async () => {
    const { token } = await login()
    await device('expired-device', (await sessionByToken(token))!.session_hash)
    vi.setSystemTime(now + lifetime)
    await revokeSession(event(token))
    expect(await authDb().prepare('SELECT 1 FROM sessions WHERE account_id=?').get(account.id)).toBeNull()
    expect(
      await authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get('expired-device'),
    ).toBeNull()
  })
  it('replaces the previous browser session when signing in again', async () => {
    const { token } = await login()
    const request = event(token)
    await createSession(request, other)
    expect(await sessionByToken(token)).toBeUndefined()
    expect(await session(event(cookie(request).token))).toMatchObject({ accountId: other.id })
    expect(
      await authDb()
        .prepare(
          "SELECT conname FROM pg_constraint WHERE connamespace='auth'::regnamespace AND NOT convalidated",
        )
        .all(),
    ).toEqual([])
  })
})
