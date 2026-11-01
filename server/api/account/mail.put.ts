import { z } from 'zod'
import { verifyMailLogin } from '../../lib/mail'
import { authDb, credentials, currentAccount, saveCredentials } from '../../lib/accounts'
import { rateLimit } from '../../lib/auth'
import { mailServerKey, parseMailServer, serverHost } from '../../lib/server-identity'
import { startAccountLive } from '../../lib/live-mail'
import { queueAccountJob } from '../../lib/background-jobs'
/** Connects (or reconnects) the user's mailbox after verifying the login with the server. */
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-connect', 10)
  const body = validateInput(
    z.object({
      server: z.string().trim().min(1).max(512),
      port: z.number().int().min(1).max(65535).optional(),
      security: z.enum(['tls', 'starttls']).optional(),
      user: z.string().trim().min(1).max(320),
      password: z.string().min(1).max(1024),
    }),
    await readBody(event),
  )
  const server = parseMailServer(body.server, body.port, body.security)
  let valid = false
  try {
    valid = await verifyMailLogin(body.user, body.password, server)
  } catch {
    /* reported generically below */
  }
  if (!valid) throw createError({ statusCode: 400, message: 'The mail server did not accept this login.' })
  const account = (await currentAccount())!
  const saved = await credentials(account.id)
  const mail = {
    ...server,
    host: serverHost(server.host),
    security: server.security || 'tls',
    user: body.user,
    password: body.password,
  }
  // One mailbox per user until multiple mail accounts exist; swapping would mix two indexes.
  if (
    saved.mail.host &&
    (mailServerKey(saved.mail) !== mailServerKey(mail) ||
      saved.mail.user.toLowerCase() !== mail.user.toLowerCase())
  ) {
    throw createError({
      statusCode: 409,
      message: 'This account already has a mailbox. Reconnect that same mailbox.',
    })
  }
  await saveCredentials(account.id, { ...saved, mail })
  await authDb().prepare('UPDATE accounts SET server_key=? WHERE id=?').run(mailServerKey(mail), account.id)
  await startAccountLive(account.id)
  await queueAccountJob('mail:sync', { id: account.id })
  return { ok: true }
})
