import * as audit from '../server/lib/audit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authDb, getAccount, listAccounts, type Account } from '../server/lib/accounts'
import { createSession, sessionByToken } from '../server/lib/browser-sessions'
import { requestEvent, responseHeader } from './helpers/http'
import { sealSecret } from '../server/lib/secret-box'
import { base32Encode, totpCode, totpStep, verifyTotp } from '../server/lib/totp'
import {
  authOptions,
  beginTotp,
  changePassword,
  checkSecondFactor,
  completeSecondFactor,
  createInvite,
  deleteUser,
  enableTotp,
  instanceOverview,
  registerUser,
  setSignupMode,
  startSecondFactor,
  updateUser,
  verifyPasswordLogin,
} from '../server/lib/users'

let fixture: string
const password = 'correct horse battery'
beforeEach(async () => {
  fixture = (await listAccounts())[0]!.id
  await authDb().prepare('DELETE FROM accounts WHERE id<>?').run(fixture)
  await authDb().prepare('DELETE FROM invites').run()
  await setSignupMode('invite')
})
const invite = async (role: 'admin' | 'user' = 'user', email?: string) =>
  (await createInvite(fixture, { role, days: 7, email })).token
async function signIn(account: Account) {
  const event = requestEvent(new Request('http://localhost:3010/api/auth/login'))
  await createSession(event, account)
  return responseHeader(event, 'set-cookie').match(/imapmcp_session=([^;]+)/)![1]!
}

describe('TOTP', () => {
  it('matches the RFC 6238 reference vector', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'))
    expect(totpCode(secret, 1)).toBe('287082')
    expect(totpCode(secret, 37037036)).toBe('081804')
  })
  it('accepts one step of drift and refuses reuse', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'))
    const now = Date.now()
    const step = totpStep(now)
    expect(verifyTotp(secret, totpCode(secret, step - 1), null, now)).toBe(step - 1)
    expect(verifyTotp(secret, totpCode(secret, step - 2), null, now)).toBeNull()
    expect(verifyTotp(secret, totpCode(secret, step), step, now)).toBeNull()
  })
})

describe('registration', () => {
  it('needs an invite unless sign-up is open', async () => {
    await expect(registerUser({ email: 'a@example.test', password, name: 'A' })).rejects.toThrow(/invitation/)
    expect(await authOptions()).toEqual({ setup: false, signup: false })
    await setSignupMode('open')
    expect(await authOptions()).toEqual({ setup: false, signup: true })
    const account = await registerUser({ email: 'a@example.test', password, name: 'A' })
    expect(await getAccount(account.id)).toBeTruthy()
    await expect(registerUser({ email: 'A@Example.test', password, name: '' })).rejects.toThrow(
      /already exists/,
    )
  })
  it('uses an invite once, for its email, with its role', async () => {
    const token = await invite('admin', 'boss@example.test')
    await expect(
      registerUser({ email: 'other@example.test', password, name: '', invite: token }),
    ).rejects.toThrow(/different email/)
    const account = await registerUser({ email: 'boss@example.test', password, name: '', invite: token })
    expect(
      (await authDb().prepare('SELECT role FROM accounts WHERE id=?').one<{ role: string }>(account.id)).role,
    ).toBe('admin')
    await expect(
      registerUser({ email: 'x@example.test', password, name: '', invite: token }),
    ).rejects.toThrow(/no longer valid/)
  })
  it('refuses expired invites', async () => {
    const token = await invite()
    await authDb().prepare('UPDATE invites SET expires_at=1').run()
    await expect(
      registerUser({ email: 'late@example.test', password, name: '', invite: token }),
    ).rejects.toThrow(/no longer valid/)
  })
})

describe('signing in', () => {
  it('checks the password and refuses disabled accounts', async () => {
    const admin = await registerUser({
      email: 'admin@example.test',
      password,
      name: '',
      invite: await invite('admin'),
    })
    const user = await registerUser({
      email: 'user@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    expect((await verifyPasswordLogin('USER@example.test', password))?.id).toBe(user.id)
    expect(await verifyPasswordLogin('user@example.test', 'wrong password!')).toBeNull()
    expect(await verifyPasswordLogin('nobody@example.test', password)).toBeNull()
    const first = await signIn(user)
    const second = await signIn(user)
    const adminToken = await signIn(admin)
    await updateUser(admin.id, user.id, { disabled: true })
    await expect(verifyPasswordLogin('user@example.test', password)).rejects.toThrow(/disabled/)
    expect(await getAccount(user.id)).toBeUndefined()
    expect(await sessionByToken(first)).toBeUndefined()
    expect(await sessionByToken(second)).toBeUndefined()
    expect(await sessionByToken(adminToken)).toBeDefined()
    expect(
      await authDb().prepare('SELECT 1 AS found FROM sessions WHERE account_id=?').get(user.id),
    ).toBeNull()
  })
  it('keeps at least one active administrator', async () => {
    const admin = await registerUser({
      email: 'admin@example.test',
      password,
      name: '',
      invite: await invite('admin'),
    })
    await expect(updateUser(admin.id, admin.id, { role: 'user' })).rejects.toThrow(/at least one/)
    await expect(updateUser(admin.id, admin.id, { disabled: true })).rejects.toThrow(/your own/)
  })
  it('requires the current password to change it and signs out other devices', async () => {
    const user = await registerUser({
      email: 'user@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    const current = await signIn(user)
    const other = await signIn(user)
    const sessionHash = (await sessionByToken(current))!.session_hash
    await expect(
      changePassword(user.id, sessionHash, { current: 'nope', password: 'another long one' }),
    ).rejects.toThrow(/current password/)
    expect(await sessionByToken(other)).toBeDefined()
    await changePassword(user.id, sessionHash, { current: password, password: 'another long one' })
    expect(await verifyPasswordLogin('user@example.test', 'another long one')).toBeTruthy()
    expect(await sessionByToken(current)).toBeDefined()
    expect(await sessionByToken(other)).toBeUndefined()
  })
})

describe('second factor', () => {
  it('requires a stored password for setup and activation', async () => {
    const user = await registerUser({
      email: 'passwordless@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    const { secret } = await beginTotp(user.id, user.email)
    await authDb().prepare('UPDATE accounts SET password_hash=NULL WHERE id=?').run(user.id)
    await expect(enableTotp(user.id, totpCode(secret, totpStep()))).rejects.toMatchObject({ statusCode: 409 })
    await expect(beginTotp(user.id, user.email)).rejects.toMatchObject({ statusCode: 409 })
  })
  it('activates a pending enrollment only once and refuses setup after activation', async () => {
    const user = await registerUser({
      email: 'once@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    const first = await beginTotp(user.id, user.email)
    const second = await beginTotp(user.id, user.email)
    await expect(enableTotp(user.id, totpCode(first.secret, totpStep()))).rejects.toThrow()
    const result = await Promise.allSettled(
      [1, 2].map(() => enableTotp(user.id, totpCode(second.secret, totpStep()))),
    )
    expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    await expect(beginTotp(user.id, user.email)).rejects.toMatchObject({ statusCode: 409 })
  })
  it('enables TOTP, then accepts each code once and each recovery code once', async () => {
    const user = await registerUser({ email: 'mfa@example.test', password, name: '', invite: await invite() })
    const { secret } = await beginTotp(user.id, user.email)
    const step = totpStep()
    const codes = await enableTotp(user.id, totpCode(secret, step))
    expect(codes).toHaveLength(10)
    // The enabling code is spent; the next step's code works once.
    expect(await checkSecondFactor(user.id, totpCode(secret, step))).toBe(false)
    expect(await checkSecondFactor(user.id, totpCode(secret, step + 1))).toBe(true)
    expect(await checkSecondFactor(user.id, totpCode(secret, step + 1))).toBe(false)
    expect(await checkSecondFactor(user.id, codes[0]!.toUpperCase())).toBe(true)
    expect(await checkSecondFactor(user.id, codes[0]!)).toBe(false)
  })
  it('signs in through a pending challenge with limited attempts', async () => {
    const user = await registerUser({ email: 'mfa@example.test', password, name: '', invite: await invite() })
    const { secret } = await beginTotp(user.id, user.email)
    const codes = await enableTotp(user.id, totpCode(secret, totpStep()))
    const challenge = await startSecondFactor(user.id)
    await expect(completeSecondFactor(challenge, '000000')).rejects.toThrow(/did not match/)
    const done = await completeSecondFactor(challenge, codes[1]!)
    expect(done).toMatchObject({ id: user.id })
    await expect(completeSecondFactor(challenge, codes[2]!)).rejects.toThrow(/expired/)
    const capped = await startSecondFactor(user.id)
    for (let i = 0; i < 5; i++) await completeSecondFactor(capped, '000000').catch(() => {})
    await expect(completeSecondFactor(capped, codes[3]!)).rejects.toThrow(/expired/)
  })
  it('signs out other devices when turning on two-step sign-in', async () => {
    const user = await registerUser({ email: 'mfa@example.test', password, name: '', invite: await invite() })
    const current = await signIn(user)
    const other = await signIn(user)
    const { secret } = await beginTotp(user.id, user.email)
    const sessionHash = (await sessionByToken(current))!.session_hash
    await enableTotp(user.id, totpCode(secret, totpStep()), sessionHash)
    expect(await sessionByToken(current)).toBeDefined()
    expect(await sessionByToken(other)).toBeUndefined()
  })
})

describe('administration', () => {
  it('audits only transitions in the sign-up policy', async () => {
    await authDb().prepare("DELETE FROM instance_settings WHERE key='signup'").run()
    await setSignupMode('invite', fixture)
    expect((await audit.listAudit()).filter(entry => entry.action === 'signup.change')).toEqual([])

    await Promise.all([setSignupMode('open', fixture), setSignupMode('open', fixture)])
    expect(await authOptions()).toMatchObject({ signup: true })
    await setSignupMode('invite', fixture)
    await setSignupMode('invite', fixture)
    const changes = (await audit.listAudit()).filter(entry => entry.action === 'signup.change')
    expect(changes.map(entry => entry.detail)).toEqual(['Invite only', 'Open sign-up'])
  })

  it('rolls back a role change when its audit insert fails', async () => {
    const member = await registerUser({
      email: 'audit@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    const log = vi.spyOn(audit, 'recordAudit').mockRejectedValueOnce(new Error('audit unavailable'))
    try {
      await expect(updateUser(fixture, member.id, { role: 'admin' })).rejects.toThrow('audit unavailable')
      expect(await authDb().prepare('SELECT role FROM accounts WHERE id=?').get(member.id)).toEqual({
        role: 'user',
      })
    } finally {
      log.mockRestore()
    }
  })
  it('serializes competing deletions and retains only the successful audit snapshot', async () => {
    const admins = await Promise.all(
      ['a', 'b'].map(
        async name =>
          await registerUser({
            email: `${name}@admin.test`,
            password,
            name,
            invite: await invite('admin'),
          }),
      ),
    )
    const results = await Promise.allSettled(admins.map(admin => deleteUser(fixture, admin.id)))
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const entries = (await audit.listAudit()).filter(
      entry => entry.action === 'user.delete' && entry.target_email.endsWith('@admin.test'),
    )
    expect(entries).toHaveLength(1)
    expect(
      await authDb().prepare('SELECT 1 FROM accounts WHERE email=?').get(entries[0]!.target_email),
    ).toBeNull()
  })
  it('summarizes the instance and deletes other users with their data', async () => {
    const admin = await registerUser({
      email: 'admin@example.test',
      password,
      name: '',
      invite: await invite('admin'),
    })
    const user = await registerUser({
      email: 'user@example.test',
      password,
      name: '',
      invite: await invite(),
    })
    await invite()
    const overview = await instanceOverview()
    expect(overview.users).toMatchObject({ total: 3, active: 3, admins: 1 })
    expect(overview.invites).toBe(1)
    await expect(deleteUser(admin.id, admin.id)).rejects.toThrow(/your own/)
    await sealSecret(user.id, 'fixture', 'cached key')
    await deleteUser(admin.id, user.id)
    expect(await authDb().prepare('SELECT 1 AS found FROM accounts WHERE id=?').get(user.id)).toBeNull()
    // The data key leaves the cache with the user, so nothing can seal or open their secrets.
    await expect(sealSecret(user.id, 'fixture', 'after delete')).rejects.toThrow(/Account not found/)
  })
})
