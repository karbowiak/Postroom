import { z } from 'zod'
import { verifyMailLogin } from '../../lib/mail'
import { createSession, rateLimit } from '../../lib/auth'
import { registerAccount } from '../../lib/accounts'
import { parseMailServer } from '../../lib/server-identity'
import { startAccountLive } from '../../lib/live-mail'
import { queueAccountJob } from '../../lib/background-jobs'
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
  const account = await registerAccount({
    ...server,
    user: body.email,
    password: body.password,
  })
  await createSession(event, account, body.remember)
  await startAccountLive(account.id)
  for (const job of ['mail:sync', 'dav:sync', 'embeddings:process', 'ai:classify'] as const) {
    await queueAccountJob(job, { id: account.id })
  }
  return { email: account.email }
})
