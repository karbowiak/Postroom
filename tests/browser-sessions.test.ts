import { createMailAccount, deleteMailAccount } from '../server/lib/mail-accounts'
import { accountProfile, listUsers } from '../server/lib/users'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { H3Event } from 'h3'
import { requestEvent, responseHeader } from './helpers/http'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import {
  createSession,
  renewSession,
  revokeSession,
  session,
  sessionByToken,
} from '../server/lib/browser-sessions'
import { socketOpen, socketMessage, stopSocketHub } from '../server/lib/live-socket'
const hour = 3600000
const day = 24 * hour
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
      headers: { Origin: 'http://localhost:3010', ...(token ? { Cookie: `imapmcp_session=${token}` } : {}) },
    }),
  )
}
function cookie(request: H3Event) {
  const header = responseHeader(request, 'set-cookie')
  return { header, token: header.match(/imapmcp_session=([^;]+)/)?.[1] || '' }
}
async function login(remember = false) {
  const request = event()
  await createSession(request, account, remember)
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
  it('keeps the default 12-hour expiry and secure cookie attributes', async () => {
    const { token, header } = await login()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Lax')
    expect(header).toContain('Path=/')
    expect(header).toContain('Max-Age=43200')
    expect(await session(event(token))).toEqual({
      accountId: account.id,
      email: account.email,
      name: '',
      role: 'user',
      mailConnected: false,
      expires_at: now + 12 * hour,
      remembered: false,
    })
    vi.setSystemTime(now + 12 * hour)
    expect(await sessionByToken(token)).toBeUndefined()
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
  it('remembers a browser for 30 days, including after overnight inactivity', async () => {
    const { token, header } = await login(true)
    expect(header).toContain('Max-Age=2592000')
    vi.setSystemTime(now + 14 * hour)
    expect(await renewSession(event(token))).toMatchObject({ remembered: true, expires_at: now + 30 * day })
    vi.setSystemTime(now + 30 * day)
    await expect(async () => await renewSession(event(token))).rejects.toThrow('Sign in')
  })
  it('stores only token hashes and never accepts the stable identity as a cookie', async () => {
    const { token } = await login(true)
    const row = (await sessionByToken(token))!
    expect(row.session_hash).not.toBe(digest(token))
    expect(await sessionByToken(row.session_hash)).toBeUndefined()
    const stored = await authDb()
      .prepare('SELECT * FROM browser_sessions WHERE session_hash=?')
      .get(row.session_hash)
    expect(JSON.stringify(stored)).not.toContain(token)
    expect(stored).toMatchObject({ current_hash: digest(token), remembered: 1 })
  })
  it('rotates daily, tolerates concurrent requests and rejects the old token after the overlap', async () => {
    const { token } = await login(true)
    vi.setSystemTime(now + day)
    const first = event(token)
    expect((await renewSession(first)).expires_at).toBe(now + 30 * day)
    const rotated = cookie(first)
    expect(rotated.token).not.toBe(token)
    expect(rotated.header).toContain('Max-Age=2505600')
    const concurrent = event(token)
    expect((await renewSession(concurrent)).accountId).toBe(account.id)
    expect(cookie(concurrent).token).toBe(rotated.token)
    expect(await sessionByToken(rotated.token)).toMatchObject({ account_id: account.id })
    vi.setSystemTime(now + day + 60000)
    expect(await sessionByToken(token)).toBeUndefined()
    await expect(async () => await renewSession(event(token))).rejects.toThrow('Sign in')
    expect(await sessionByToken(rotated.token)).toBeDefined()
  })
  it('does not reset the absolute deadline through repeated renewal', async () => {
    let { token } = await login(true)
    for (let elapsed = 1; elapsed < 30; elapsed++) {
      vi.setSystemTime(now + elapsed * day)
      const request = event(token)
      expect((await renewSession(request)).expires_at).toBe(now + 30 * day)
      token = cookie(request).token
    }
    vi.setSystemTime(now + 30 * day)
    await expect(async () => await renewSession(event(token))).rejects.toThrow('Sign in')
  })
  it('retains existing sessions and their original expiry without upgrading them', async () => {
    await authDb()
      .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
      .run(digest('legacy-token'), account.id, account.email, now + hour)
    expect(await renewSession(event('legacy-token'))).toMatchObject({
      remembered: false,
      expires_at: now + hour,
    })
    vi.setSystemTime(now + hour)
    expect(await sessionByToken('legacy-token')).toBeUndefined()
  })
  it('keeps open sockets working after rotation and revokes them on sign-out', async () => {
    const { token } = await login(true)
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
    const first = await login(true)
    const second = await login(true)
    const otherEvent = event()
    await createSession(otherEvent, other, true)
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
    vi.setSystemTime(now + day)
    await revokeSession(event(token))
    expect(await authDb().prepare('SELECT 1 FROM sessions WHERE account_id=?').get(account.id)).toBeNull()
    expect(
      await authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get('expired-device'),
    ).toBeNull()
  })
  it('replaces the previous browser session when signing in again', async () => {
    const { token } = await login(true)
    const request = event(token)
    await createSession(request, other)
    expect(await sessionByToken(token)).toBeUndefined()
    expect(await session(event(cookie(request).token))).toMatchObject({
      accountId: other.id,
      remembered: false,
    })
    expect(
      await authDb()
        .prepare(
          "SELECT conname FROM pg_constraint WHERE connamespace='auth'::regnamespace AND NOT convalidated",
        )
        .all(),
    ).toEqual([])
  })
})
