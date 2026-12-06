import { randomBytes, randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { withAccount } from './account-context'
import { authDb, digest, emptyCredentials, encryptCredentials, type Account } from './accounts'
import { setDefaultAccount } from './postgres'
import { createUserKey, forgetUserKey, openSecret, sealSecret } from './secret-box'
import { seedAccount } from './seed-account'
import { newTotpSecret, totpUri, verifyTotp } from './totp'

export type Role = 'admin' | 'user'
export const passwordSchema = z
  .string()
  .min(10, 'Use at least 10 characters.')
  .max(256, 'Use at most 256 characters.')
export const emailSchema = z.email().max(320)

const token = () => randomBytes(32).toString('base64url')
const now = () => Date.now()
export const hashPassword = async (password: string) =>
  await Bun.password.hash(password, { algorithm: 'argon2id' })
// Unknown emails still pay for one verification, so response time does not reveal which accounts exist.
let dummyHash: Promise<string> | undefined
const dummy = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')))

// ---- Instance policy ----------------------------------------------------------------------------

export type SignupMode = 'invite' | 'open'
export async function signupMode(): Promise<SignupMode> {
  const row = await authDb()
    .prepare("SELECT value FROM instance_settings WHERE key='signup'")
    .get<{ value: string }>()
  return row?.value === 'open' ? 'open' : 'invite'
}
export async function setSignupMode(mode: SignupMode) {
  await authDb()
    .prepare(
      "INSERT INTO instance_settings(key,value) VALUES('signup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(mode)
}

/** What the sign-in page offers: first-run setup, open sign-up, and mail sign-in for accounts without a password. */
export async function authOptions() {
  const row = await authDb()
    .prepare(
      `SELECT count(*)::int AS account_count,
      count(*) FILTER (WHERE password_hash IS NULL AND server_key<>'' AND disabled_at IS NULL)::int AS legacy
    FROM accounts`,
    )
    .one<{ account_count: number; legacy: number }>()
  return {
    setup: row.account_count === 0,
    signup: (await signupMode()) === 'open',
    mailLogin: row.legacy > 0,
  }
}

// ---- Registration and invites -------------------------------------------------------------------

export type InviteRow = { email: string | null; role: Role; expires_at: number }

export async function inviteByToken(value: string) {
  if (!value || value.length > 128) return null
  return await authDb()
    .prepare(
      'SELECT email,role,expires_at FROM invites WHERE token_hash=? AND used_at IS NULL AND expires_at>?',
    )
    .get<InviteRow>(digest(value), now())
}

/**
 * Creates a password account. The very first account becomes admin; after that a valid invite is
 * required unless an admin has opened sign-up. Registration is serialized, so two people racing to
 * be first cannot both become admin.
 */
export async function registerUser(input: {
  email: string
  password: string
  name: string
  invite?: string
}) {
  const email = input.email.trim()
  const passwordHash = await hashPassword(input.password)
  const account = await authDb()
    .transaction(async () => {
      await authDb().prepare("SELECT pg_advisory_xact_lock(hashtextextended('postroom:register',0))").get()
      const { count } = await authDb()
        .prepare('SELECT count(*)::int AS count FROM accounts')
        .one<{ count: number }>()
      let role: Role = 'user'
      if (!count) {
        role = 'admin'
      } else if (input.invite) {
        const invite = await authDb()
          .prepare(
            'SELECT email,role FROM invites WHERE token_hash=? AND used_at IS NULL AND expires_at>? FOR UPDATE',
          )
          .get<{ email: string | null; role: Role }>(digest(input.invite), now())
        if (!invite) throw createError({ statusCode: 403, message: 'This invite link is no longer valid.' })
        if (invite.email && invite.email.toLowerCase() !== email.toLowerCase()) {
          throw createError({ statusCode: 403, message: 'This invite is for a different email address.' })
        }
        role = invite.role
      } else if ((await signupMode()) !== 'open') {
        throw createError({ statusCode: 403, message: 'Sign-up is by invitation only.' })
      }
      if (await authDb().prepare('SELECT 1 AS found FROM accounts WHERE lower(email)=lower(?)').get(email)) {
        throw createError({ statusCode: 409, message: 'An account with this email already exists.' })
      }
      const account = await insertUser({ email, name: input.name.trim(), passwordHash, role })
      if (input.invite && count) {
        await authDb()
          .prepare('UPDATE invites SET used_at=?,used_by=? WHERE token_hash=?')
          .run(account.created_at, account.id, digest(input.invite))
      }
      return account
    })
    .immediate()
  setDefaultAccount((await firstActiveAccount())?.id)
  return account
}
/** Writes a new user with their own data key and empty credentials, and seeds their data. */
export async function insertUser(input: { email: string; name: string; passwordHash: string; role: Role }) {
  const id = randomUUID()
  const createdAt = now()
  await authDb()
    .prepare(
      `INSERT INTO accounts(id,email,name,data_key,credentials,created_at,server_key,password_hash,password_changed_at,role)
    VALUES(?,?,?,?,?,?,'',?,?,?)`,
    )
    .run(
      id,
      input.email,
      input.name,
      createUserKey(id),
      await encryptCredentials(id, emptyCredentials()),
      createdAt,
      input.passwordHash,
      createdAt,
      input.role,
    )
  await withAccount(id, async () => await seedAccount())
  return { id, email: input.email, created_at: createdAt } satisfies Account
}
async function firstActiveAccount() {
  return await authDb()
    .prepare('SELECT id FROM accounts WHERE disabled_at IS NULL ORDER BY created_at LIMIT 1')
    .get<{ id: string }>()
}

export async function createInvite(
  createdBy: string,
  input: { email?: string; role: Role; days: number; note?: string },
) {
  const value = token()
  const createdAt = now()
  await authDb()
    .prepare(
      'INSERT INTO invites(token_hash,email,role,note,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      digest(value),
      input.email?.trim() || null,
      input.role,
      input.note || '',
      createdBy,
      createdAt,
      createdAt + input.days * 86_400_000,
    )
  return { token: value, expiresAt: createdAt + input.days * 86_400_000 }
}
export async function listInvites() {
  return await authDb()
    .prepare(
      `SELECT i.token_hash AS id,i.email,i.role,i.note,i.created_at,i.expires_at,i.used_at,u.email AS used_by_email
    FROM invites i LEFT JOIN accounts u ON u.id=i.used_by
    WHERE i.used_at IS NOT NULL OR i.expires_at>? ORDER BY i.created_at DESC LIMIT 100`,
    )
    .all<{
      id: string
      email: string | null
      role: Role
      note: string
      created_at: number
      expires_at: number
      used_at: number | null
      used_by_email: string | null
    }>(now() - 30 * 86_400_000)
}
export async function revokeInvite(id: string) {
  return (await authDb().prepare('DELETE FROM invites WHERE token_hash=? AND used_at IS NULL').run(id))
    .changes
}

// ---- Signing in ---------------------------------------------------------------------------------

type LoginRow = Account & {
  password_hash: string
  disabled_at: number | null
  totp_enabled_at: number | null
}

/** The account for a correct email and password, or null. Disabled accounts are refused explicitly. */
export async function verifyPasswordLogin(email: string, password: string) {
  const row = await authDb()
    .prepare(
      `SELECT id,email,created_at,password_hash,disabled_at,totp_enabled_at FROM accounts
    WHERE lower(email)=lower(?) AND password_hash IS NOT NULL`,
    )
    .get<LoginRow>(email.trim())
  const valid = await Bun.password.verify(password, row?.password_hash || (await dummy()))
  if (!row || !valid) return null
  if (row.disabled_at) {
    throw createError({ statusCode: 403, message: 'This account is disabled. Ask an administrator.' })
  }
  return row
}

const challengeLifetime = 5 * 60_000
/** A password was accepted; the second factor must arrive within five minutes and five tries. */
export async function startSecondFactor(accountId: string, remember: boolean) {
  const value = token()
  await authDb()
    .prepare(
      "INSERT INTO auth_challenges(id,kind,account_id,remember,expires_at) VALUES(?,'second-factor',?,?,?)",
    )
    .run(digest(value), accountId, +remember, now() + challengeLifetime)
  return value
}
/** Checks a TOTP or recovery code against a pending sign-in; returns the account to sign in. */
export async function completeSecondFactor(challenge: string, code: string) {
  const id = digest(challenge)
  const row = await authDb()
    .prepare(
      `UPDATE auth_challenges SET attempts=attempts+1 WHERE id=? AND kind='second-factor' AND expires_at>? AND attempts<5
    RETURNING account_id,remember`,
    )
    .get<{ account_id: string; remember: number }>(id, now())
  if (!row) {
    throw createError({ statusCode: 401, message: 'This sign-in expired. Enter your password again.' })
  }
  if (!(await checkSecondFactor(row.account_id, code))) {
    throw createError({ statusCode: 401, message: 'That code did not match. Try the current one.' })
  }
  await authDb().prepare('DELETE FROM auth_challenges WHERE id=?').run(id)
  const account = await authDb()
    .prepare('SELECT id,email,created_at FROM accounts WHERE id=? AND disabled_at IS NULL')
    .get<Account>(row.account_id)
  if (!account) {
    throw createError({ statusCode: 403, message: 'This account is disabled. Ask an administrator.' })
  }
  return { account, remember: !!row.remember }
}

/** A current authenticator code (each usable once) or an unused recovery code. */
export async function checkSecondFactor(accountId: string, code: string) {
  const row = await authDb()
    .prepare('SELECT totp_secret,totp_last_step FROM accounts WHERE id=? AND totp_enabled_at IS NOT NULL')
    .get<{ totp_secret: string; totp_last_step: number | null }>(accountId)
  if (!row) return false
  const clean = code.replace(/\s/g, '')
  if (/^\d{6}$/.test(clean)) {
    const step = verifyTotp(await openSecret(accountId, 'totp', row.totp_secret), clean, row.totp_last_step)
    if (step === null) return false
    // The conditional update makes a code single-use even when two requests race.
    return !!(
      await authDb()
        .prepare(
          'UPDATE accounts SET totp_last_step=? WHERE id=? AND (totp_last_step IS NULL OR totp_last_step<?)',
        )
        .run(step, accountId, step)
    ).changes
  }
  return !!(
    await authDb()
      .prepare('UPDATE recovery_codes SET used_at=? WHERE account_id=? AND code_hash=? AND used_at IS NULL')
      .run(now(), accountId, digest(normalizeRecovery(clean)))
  ).changes
}
const normalizeRecovery = (code: string) => code.replace(/[\s-]/g, '').toLowerCase()

export async function expireChallenges() {
  await authDb().prepare('DELETE FROM auth_challenges WHERE expires_at<?').run(now())
}

// ---- The signed-in user's own account -----------------------------------------------------------

export async function accountProfile(accountId: string) {
  const row = await authDb()
    .prepare(
      `SELECT id,email,name,role,created_at,password_changed_at,totp_enabled_at,server_key<>'' AS mail_connected,
      password_hash IS NOT NULL AS has_password,
      (SELECT count(*)::int FROM recovery_codes r WHERE r.account_id=a.id AND r.used_at IS NULL) AS recovery_left
    FROM accounts a WHERE id=?`,
    )
    .one<{
      id: string
      email: string
      name: string
      role: Role
      created_at: number
      password_changed_at: number | null
      totp_enabled_at: number | null
      mail_connected: boolean
      has_password: boolean
      recovery_left: number
    }>(accountId)
  const passkeys = await authDb()
    .prepare(
      'SELECT id,name,device_type,backed_up,created_at,last_used_at FROM passkeys WHERE account_id=? ORDER BY created_at',
    )
    .all<{
      id: string
      name: string
      device_type: string
      backed_up: number
      created_at: number
      last_used_at: number | null
    }>(accountId)
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at,
    hasPassword: !!row.has_password,
    passwordChangedAt: row.password_changed_at,
    mailConnected: !!row.mail_connected,
    totp: {
      enabled: !!row.totp_enabled_at,
      enabledAt: row.totp_enabled_at,
      recoveryCodesLeft: row.recovery_left,
    },
    passkeys: passkeys.map(key => ({
      id: key.id,
      name: key.name,
      synced: !!key.backed_up,
      createdAt: key.created_at,
      lastUsedAt: key.last_used_at,
    })),
  }
}

export async function updateName(accountId: string, name: string) {
  await authDb().prepare('UPDATE accounts SET name=? WHERE id=?').run(name.trim(), accountId)
}

/**
 * Sets or changes the password. Changing one needs the current password; an account without one
 * (signed in through its mailbox) may set it directly. Other sessions are signed out.
 */
export async function changePassword(
  accountId: string,
  sessionHash: string,
  input: { current?: string; password: string },
) {
  const row = await authDb()
    .prepare('SELECT password_hash FROM accounts WHERE id=?')
    .one<{ password_hash: string | null }>(accountId)
  if (row.password_hash && !(await Bun.password.verify(input.current || '', row.password_hash))) {
    throw createError({ statusCode: 403, message: 'Your current password is not correct.' })
  }
  await setPassword(accountId, input.password)
  await authDb()
    .prepare('DELETE FROM sessions WHERE account_id=? AND token_hash<>?')
    .run(accountId, sessionHash)
}

/** Stores a new password. Sign-in emails are unique among accounts that have a password. */
export async function setPassword(accountId: string, password: string) {
  const row = await authDb()
    .prepare('SELECT email FROM accounts WHERE id=?')
    .one<{ email: string }>(accountId)
  if (
    await authDb()
      .prepare(
        'SELECT 1 AS found FROM accounts WHERE lower(email)=lower(?) AND id<>? AND password_hash IS NOT NULL',
      )
      .get(row.email, accountId)
  ) {
    throw createError({ statusCode: 409, message: 'Another account already signs in with this email.' })
  }
  await authDb()
    .prepare('UPDATE accounts SET password_hash=?,password_changed_at=? WHERE id=?')
    .run(await hashPassword(password), now(), accountId)
}

/**
 * Changes the sign-in email after confirming the password. Accounts still signing in through their
 * mailbox cannot: that sign-in matches on this email, so they set a password first.
 */
export async function changeEmail(accountId: string, password: string, email: string) {
  const row = await authDb()
    .prepare('SELECT password_hash FROM accounts WHERE id=?')
    .one<{ password_hash: string | null }>(accountId)
  if (!row.password_hash) {
    throw createError({ statusCode: 409, message: 'Set a password before changing your email.' })
  }
  if (!(await Bun.password.verify(password, row.password_hash))) {
    throw createError({ statusCode: 403, message: 'Your password is not correct.' })
  }
  const next = email.trim()
  if (
    await authDb()
      .prepare('SELECT 1 AS found FROM accounts WHERE lower(email)=lower(?) AND id<>?')
      .get(next, accountId)
  ) {
    throw createError({ statusCode: 409, message: 'Another account already uses this email.' })
  }
  await authDb().prepare('UPDATE accounts SET email=? WHERE id=?').run(next, accountId)
  await authDb().prepare('UPDATE sessions SET email=? WHERE account_id=?').run(next, accountId)
}

/** Starts authenticator setup: a fresh secret, stored sealed but not yet enabled. */
export async function beginTotp(accountId: string, email: string) {
  const secret = newTotpSecret()
  await authDb()
    .prepare(
      'UPDATE accounts SET totp_secret=?,totp_enabled_at=NULL,totp_last_step=NULL WHERE id=? AND totp_enabled_at IS NULL',
    )
    .run(await sealSecret(accountId, 'totp', secret), accountId)
  return { secret, uri: totpUri(secret, email) }
}
/** Enables the pending secret once the app proves it has it; returns fresh recovery codes, shown once. */
export async function enableTotp(accountId: string, code: string) {
  const row = await authDb()
    .prepare(
      'SELECT totp_secret FROM accounts WHERE id=? AND totp_enabled_at IS NULL AND totp_secret IS NOT NULL',
    )
    .get<{ totp_secret: string }>(accountId)
  if (!row) throw createError({ statusCode: 409, message: 'Start authenticator setup again.' })
  const step = verifyTotp(await openSecret(accountId, 'totp', row.totp_secret), code)
  if (step === null) {
    throw createError({ statusCode: 400, message: 'That code did not match. Check the time on your phone.' })
  }
  await authDb()
    .prepare('UPDATE accounts SET totp_enabled_at=?,totp_last_step=? WHERE id=?')
    .run(now(), step, accountId)
  return await regenerateRecoveryCodes(accountId)
}
export async function disableTotp(accountId: string) {
  await authDb()
    .prepare('UPDATE accounts SET totp_secret=NULL,totp_enabled_at=NULL,totp_last_step=NULL WHERE id=?')
    .run(accountId)
  await authDb().prepare('DELETE FROM recovery_codes WHERE account_id=?').run(accountId)
}
/** Ten single-use codes like `k7fp-2xq9-mh4c`, replacing any earlier set. */
export async function regenerateRecoveryCodes(accountId: string) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  const codes = Array.from({ length: 10 }, () => {
    const bytes = randomBytes(12)
    const chars = [...bytes].map(byte => alphabet[byte % alphabet.length]).join('')
    return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`
  })
  await authDb()
    .transaction(async () => {
      await authDb().prepare('DELETE FROM recovery_codes WHERE account_id=?').run(accountId)
      for (const code of codes) {
        await authDb()
          .prepare('INSERT INTO recovery_codes(account_id,code_hash) VALUES(?,?)')
          .run(accountId, digest(normalizeRecovery(code)))
      }
    })
    .immediate()
  return codes
}
/** Re-authentication for sensitive changes: the password, or a second-factor code. */
export async function confirmIdentity(accountId: string, input: { password?: string; code?: string }) {
  if (input.code && (await checkSecondFactor(accountId, input.code))) return
  const row = await authDb()
    .prepare('SELECT password_hash FROM accounts WHERE id=?')
    .one<{ password_hash: string | null }>(accountId)
  if (input.password && row.password_hash && (await Bun.password.verify(input.password, row.password_hash))) {
    return
  }
  throw createError({ statusCode: 403, message: 'Confirm with your password or an authenticator code.' })
}

// ---- Administration -----------------------------------------------------------------------------

export async function isAdmin(accountId: string) {
  return !!(await authDb()
    .prepare("SELECT 1 AS found FROM accounts WHERE id=? AND role='admin' AND disabled_at IS NULL")
    .get(accountId))
}
export async function listUsers() {
  return await authDb()
    .prepare(
      `SELECT a.id,a.email,a.name,a.role,a.created_at,a.disabled_at,a.password_hash IS NOT NULL AS has_password,
      a.totp_enabled_at IS NOT NULL AS has_totp,a.server_key<>'' AS mail_connected,
      (SELECT count(*)::int FROM passkeys p WHERE p.account_id=a.id) AS passkey_count,
      (SELECT count(*)::int FROM sessions s WHERE s.account_id=a.id AND s.expires_at>?) AS session_count
    FROM accounts a ORDER BY a.created_at`,
    )
    .all<{
      id: string
      email: string
      name: string
      role: Role
      created_at: number
      disabled_at: number | null
      has_password: boolean
      has_totp: boolean
      mail_connected: boolean
      passkey_count: number
      session_count: number
    }>(now())
}
/** Role and access changes. The last active admin can neither be demoted nor disabled. */
export async function updateUser(actorId: string, id: string, change: { role?: Role; disabled?: boolean }) {
  await authDb()
    .transaction(async () => {
      await authDb().prepare("SELECT pg_advisory_xact_lock(hashtextextended('postroom:admins',0))").get()
      const target = await authDb()
        .prepare('SELECT role,disabled_at FROM accounts WHERE id=?')
        .get<{ role: Role; disabled_at: number | null }>(id)
      if (!target) throw createError({ statusCode: 404, message: 'User not found.' })
      if (change.disabled && id === actorId) {
        throw createError({ statusCode: 409, message: 'You cannot disable your own account.' })
      }
      const losesAdmin =
        target.role === 'admin' && !target.disabled_at && (change.role === 'user' || change.disabled)
      if (losesAdmin) {
        const { count } = await authDb()
          .prepare("SELECT count(*)::int AS count FROM accounts WHERE role='admin' AND disabled_at IS NULL")
          .one<{ count: number }>()
        if (count <= 1) {
          throw createError({ statusCode: 409, message: 'Keep at least one active administrator.' })
        }
      }
      if (change.role) await authDb().prepare('UPDATE accounts SET role=? WHERE id=?').run(change.role, id)
      if (change.disabled !== undefined) {
        await authDb()
          .prepare('UPDATE accounts SET disabled_at=? WHERE id=?')
          .run(change.disabled ? now() : null, id)
      }
      if (change.disabled) {
        // Disabling ends every way in: browser sessions, API tokens and OAuth grants.
        for (const table of ['sessions', 'api_tokens', 'oauth_tokens', 'push_subscriptions']) {
          await authDb().prepare(`DELETE FROM ${table} WHERE account_id=?`).run(id)
        }
      }
    })
    .immediate()
}
/** Removes a user and, through cascades, all of their data. */
export async function deleteUser(actorId: string, id: string) {
  if (id === actorId) {
    throw createError({ statusCode: 409, message: 'You cannot delete your own account here.' })
  }
  const target = await authDb()
    .prepare('SELECT role,disabled_at FROM accounts WHERE id=?')
    .get<{ role: Role; disabled_at: number | null }>(id)
  if (!target) throw createError({ statusCode: 404, message: 'User not found.' })
  if (target.role === 'admin' && !target.disabled_at) {
    const { count } = await authDb()
      .prepare("SELECT count(*)::int AS count FROM accounts WHERE role='admin' AND disabled_at IS NULL")
      .one<{ count: number }>()
    if (count <= 1) throw createError({ statusCode: 409, message: 'Keep at least one active administrator.' })
  }
  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(id)
  forgetUserKey(id)
  setDefaultAccount((await firstActiveAccount())?.id)
}

/** Instance-wide numbers for the admin overview. Counts only; no account's mail or settings. */
export async function instanceOverview() {
  const users = await authDb()
    .prepare(
      `SELECT count(*)::int AS total,
      count(*) FILTER (WHERE disabled_at IS NULL)::int AS active,
      count(*) FILTER (WHERE role='admin' AND disabled_at IS NULL)::int AS admins,
      count(*) FILTER (WHERE totp_enabled_at IS NOT NULL OR EXISTS(SELECT 1 FROM passkeys p WHERE p.account_id=a.id))::int AS two_step,
      count(*) FILTER (WHERE password_hash IS NULL)::int AS without_password
    FROM accounts a`,
    )
    .one<{ total: number; active: number; admins: number; two_step: number; without_password: number }>()
  const invites = await authDb()
    .prepare('SELECT count(*)::int AS pending FROM invites WHERE used_at IS NULL AND expires_at>?')
    .one<{ pending: number }>(now())
  const queue = await authDb()
    .prepare(
      `SELECT count(*) FILTER (WHERE state='running')::int AS running,
      count(*) FILTER (WHERE state='queued')::int AS queued,
      count(*) FILTER (WHERE state='done' AND finished_at>?)::int AS done,
      count(*) FILTER (WHERE state='failed' AND finished_at>?)::int AS failed
    FROM queue.jobs`,
    )
    .one<{ running: number; queued: number; done: number; failed: number }>(
      now() - 86_400_000,
      now() - 86_400_000,
    )
  return { users, invites: invites.pending, queue, signup: await signupMode() }
}
