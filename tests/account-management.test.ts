import { beforeEach, describe, expect, it } from 'vitest'
import { createInvitedTestUser } from './helpers/accounts'
import { authDb, listAccounts } from '../server/lib/accounts'
import { listAudit, recordAudit } from '../server/lib/audit'
import { endSessions, listSessions, publicSessionId } from '../server/lib/browser-sessions'
import { completeReset, createResetLink, resetByToken } from '../server/lib/password-resets'
import { totpCode, totpStep } from '../server/lib/totp'
import { beginTotp, changeEmail, enableTotp, verifyPasswordLogin } from '../server/lib/users'
import { describeUserAgent } from '../app/utils/user-agent'

let fixture: string
const password = 'correct horse battery'
const token = (url: string) => new URL(url).searchParams.get('reset')!
beforeEach(async () => {
  fixture = (await listAccounts())[0]!.id
  await authDb().prepare('DELETE FROM accounts WHERE id<>?').run(fixture)
  await authDb().prepare('DELETE FROM audit_log').run()
  await authDb().prepare('DELETE FROM sessions').run()
})
const user = async (email = 'user@example.test') => await createInvitedTestUser(fixture, { email, password })
const session = async (accountId: string, hash: string, agent = '') =>
  await authDb()
    .prepare(
      'INSERT INTO sessions(token_hash,account_id,email,expires_at,created_at,last_seen_at,user_agent) VALUES(?,?,?,?,?,?,?)',
    )
    .run(hash, accountId, 'x', Date.now() + 60_000, Date.now(), Date.now(), agent)

describe('password reset links', () => {
  it('set a new password once and sign out every session', async () => {
    const account = await user()
    await session(account.id, 'a'.repeat(64))
    const { url } = await createResetLink(fixture, account.id, false)
    expect(await resetByToken(token(url))).toMatchObject({ email: 'user@example.test', clear_two_step: 0 })
    await completeReset(token(url), 'a brand new passphrase')
    expect(await verifyPasswordLogin('user@example.test', 'a brand new passphrase')).toBeTruthy()
    expect(await verifyPasswordLogin('user@example.test', password)).toBeNull()
    expect(
      await authDb().prepare('SELECT 1 AS found FROM sessions WHERE account_id=?').get(account.id),
    ).toBeNull()
    await expect(completeReset(token(url), 'yet another passphrase')).rejects.toThrow(/no longer valid/)
    expect((await listAudit()).map(entry => entry.action)).toEqual([
      'account.password-reset',
      'user.reset-link',
    ])
  })
  it('turn off two-step sign-in only when asked, and a new link replaces the old one', async () => {
    const account = await user()
    const { secret } = await beginTotp(account.id, account.email)
    await enableTotp(account.id, totpCode(secret, totpStep()))
    const first = await createResetLink(fixture, account.id, false)
    const second = await createResetLink(fixture, account.id, true)
    expect(await resetByToken(token(first.url))).toBeNull()
    await completeReset(token(second.url), 'a brand new passphrase')
    const row = await authDb()
      .prepare('SELECT totp_enabled_at FROM accounts WHERE id=?')
      .one<{ totp_enabled_at: number | null }>(account.id)
    expect(row.totp_enabled_at).toBeNull()
  })
})

describe('changing the sign-in email', () => {
  it('needs the password and a free address', async () => {
    const account = await user()
    await user('taken@example.test')
    await expect(changeEmail(account.id, 'wrong password!', 'new@example.test')).rejects.toThrow(
      /not correct/,
    )
    await expect(changeEmail(account.id, password, 'TAKEN@example.test')).rejects.toThrow(/already uses/)
    await changeEmail(account.id, password, 'new@example.test')
    expect(await verifyPasswordLogin('new@example.test', password)).toBeTruthy()
  })
  it('is refused for accounts still signing in through their mailbox', async () => {
    const account = await user()
    await authDb().prepare('UPDATE accounts SET password_hash=NULL WHERE id=?').run(account.id)
    await expect(changeEmail(account.id, password, 'new@example.test')).rejects.toThrow(/Set a password/)
  })
})

describe('sessions', () => {
  it('lists the account sessions and signs out one or all others', async () => {
    const account = await user()
    const mac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
    await session(account.id, 'b'.repeat(64), mac)
    await session(account.id, 'c'.repeat(64))
    await session(account.id, 'd'.repeat(64))
    await session(fixture, 'e'.repeat(64))
    const listed = await listSessions(account.id, 'b'.repeat(64))
    expect(listed).toHaveLength(3)
    expect(listed.find(item => item.current)?.userAgent).toBe(mac)
    expect(await endSessions(account.id, { id: publicSessionId('c'.repeat(64)) })).toBe(1)
    expect(await endSessions(account.id, { id: publicSessionId('e'.repeat(64)) })).toBe(0)
    expect(await endSessions(account.id, { keepHash: 'b'.repeat(64) })).toBe(1)
    expect((await listSessions(account.id)).length).toBe(1)
    expect((await listSessions(fixture)).length).toBe(1)
  })
  it('describes browsers in plain words', () => {
    expect(
      describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit Version/18.0 Safari/604.1'),
    ).toEqual({
      label: 'Safari on iPhone',
      icon: 'i-lucide-smartphone',
    })
    expect(
      describeUserAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Edg/130.0').label,
    ).toBe('Edge on Windows')
    expect(describeUserAgent('').label).toBe('Script or API client')
  })
})

describe('audit log', () => {
  it('keeps the emails after the accounts are gone', async () => {
    const account = await user('gone@example.test')
    await recordAudit(fixture, 'user.delete', account.id)
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
    expect((await listAudit())[0]).toMatchObject({ action: 'user.delete', target_email: 'gone@example.test' })
  })
})
