import { z } from 'zod'
import { verifyMailLogin } from '../../lib/mail'
import { rateLimit } from '../../lib/auth'
import { authDb, credentials, saveCredentials, type Account } from '../../lib/accounts'
import { mailServerKey, parseMailServer, serverHost } from '../../lib/server-identity'
import { signedIn } from '../../lib/sign-in'
import { migrateLegacyMailFor } from '../../lib/mail-migration'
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
  const saved = await credentials(account.id)
  await saveCredentials(account.id, {
    ...saved,
    mail: {
      ...server,
      host: serverHost(server.host),
      security: server.security || 'tls',
      user: body.email,
      password: body.password,
    },
  })
  // The mailbox's (possibly new) password reaches its mail account.
  await migrateLegacyMailFor(account.id)
  return await signedIn(event, account, body.remember)
})
