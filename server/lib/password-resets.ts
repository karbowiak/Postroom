import { randomBytes } from 'node:crypto'
import { createError } from 'h3'
import { authDb, digest } from './accounts'
import { publicUrl } from './config'
import { recordAudit } from './audit'
import { disableTotp, setPassword } from './users'

/**
 * Postroom sends no mail of its own, so a forgotten password is recovered through an administrator:
 * they create a single-use link (valid 24 hours) and pass it on. The link sets a new password and,
 * only if the administrator chose so, turns off two-step sign-in for someone who also lost their phone.
 */
const lifetime = 24 * 3_600_000

export async function createResetLink(actorId: string, accountId: string, clearTwoStep: boolean) {
  if (!(await authDb().prepare('SELECT 1 AS found FROM accounts WHERE id=?').get(accountId))) {
    throw createError({ statusCode: 404, message: 'User not found.' })
  }
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  // A new link replaces any earlier unused one for the same account.
  await authDb().prepare('DELETE FROM password_resets WHERE account_id=? AND used_at IS NULL').run(accountId)
  await authDb()
    .prepare(
      'INSERT INTO password_resets(token_hash,account_id,created_by,clear_two_step,created_at,expires_at) VALUES(?,?,?,?,?,?)',
    )
    .run(digest(token), accountId, actorId, +clearTwoStep, now, now + lifetime)
  await recordAudit(actorId, 'user.reset-link', accountId, clearTwoStep ? 'Turns off two-step sign-in' : '')
  return { url: `${publicUrl}/login?reset=${encodeURIComponent(token)}`, expiresAt: now + lifetime }
}

export async function resetByToken(token: string) {
  if (!token || token.length > 128) return null
  return await authDb()
    .prepare(
      `SELECT a.email,r.clear_two_step FROM password_resets r JOIN accounts a ON a.id=r.account_id
    WHERE r.token_hash=? AND r.used_at IS NULL AND r.expires_at>? AND a.disabled_at IS NULL`,
    )
    .get<{ email: string; clear_two_step: number }>(digest(token), Date.now())
}

/** Uses a link once: sets the password, signs out every session, and maybe clears two-step sign-in. */
export async function completeReset(token: string, password: string) {
  const row = await authDb()
    .prepare(
      `UPDATE password_resets r SET used_at=? FROM accounts a
    WHERE r.token_hash=? AND r.used_at IS NULL AND r.expires_at>? AND a.id=r.account_id AND a.disabled_at IS NULL
    RETURNING r.account_id,r.clear_two_step,a.email`,
    )
    .get<{ account_id: string; clear_two_step: number; email: string }>(Date.now(), digest(token), Date.now())
  if (!row) {
    throw createError({ statusCode: 403, message: 'This reset link is no longer valid. Ask for a new one.' })
  }
  await setPassword(row.account_id, password)
  await authDb().prepare('DELETE FROM sessions WHERE account_id=?').run(row.account_id)
  if (row.clear_two_step) await disableTotp(row.account_id)
  await recordAudit(
    row.account_id,
    'account.password-reset',
    row.account_id,
    row.clear_two_step ? 'Two-step sign-in turned off' : '',
  )
  return { email: row.email }
}
