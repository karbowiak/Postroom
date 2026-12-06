import { withAccount } from '../../lib/account-context'
import { listMailAccounts, updateMailAccount } from '../../lib/mail-accounts'
import { z } from 'zod'
import { verifyMailLogin } from '../../lib/mail'
import { rateLimit } from '../../lib/auth'
import { authDb, type Account } from '../../lib/accounts'
import { mailServerKey, parseMailServer } from '../../lib/server-identity'
import { signedIn } from '../../lib/sign-in'
/**
 * Signing in with a mailbox, for accounts created before passwords existed. It never creates an
 * account, and stops working for an account once it has a password (which may also have 2FA).
 */
export default defineEventHandler(async event => {
  await rateLimit(event, 'login', 10)
  const body = validateInput(
    z.object({
      email: z.email(),
      server: z.string().trim().min(1).max(512),
      port: z.number().int().min(1).max(65535).optional(),
      security: z.enum(['tls', 'starttls']).optional(),
      password: z.string().min(1).max(1024),
      remember: z.boolean().default(false),
    }),
    await readBody(event),
  )
  const server = parseMailServer(body.server, body.port, body.security)
  let valid = false
  try {
    valid = await verifyMailLogin(body.email, body.password, server)
  } catch {
    /* generic response avoids leaking account details */
  }
  if (!valid) {
    throw createError({
      statusCode: 401,
      message: 'Mail login failed. Check your server, email and password.',
    })
  }
  const account = await authDb()
    .prepare(
      'SELECT id,email,created_at,password_hash IS NOT NULL AS has_password FROM accounts WHERE server_key=? AND email=? AND disabled_at IS NULL',
    )
    .get<Account & { has_password: boolean }>(mailServerKey(server), body.email)
  if (!account) {
    throw createError({
      statusCode: 403,
      message: 'There is no Postroom account for this mailbox. Ask an administrator for an invite.',
    })
  }
  if (account.has_password) {
    throw createError({ statusCode: 409, message: 'This account signs in with its password now.' })
  }
  await withAccount(account.id, async () => {
    const mailbox = (await listMailAccounts()).find(
      item => item.host === server.host && item.port === server.port && item.user === body.email,
    )
    if (mailbox) await updateMailAccount(mailbox, { password: body.password })
  })
  return await signedIn(event, account, body.remember)
})
