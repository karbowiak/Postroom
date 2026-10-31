import { z } from 'zod'
import { verifyMailLogin } from '../../lib/mail'
import { createSession, rateLimit } from '../../lib/auth'
import { instanceConnections, registerAccount } from '../../lib/accounts'
import { withAccount } from '../../lib/account-context'
import { startAccountLive } from '../../lib/live-mail'
import { runAccountTask } from '../../lib/account-tasks'

export default defineEventHandler(async event => {
  rateLimit(event, 'login', 10)
  const body = validateInput(
    z.object({
      email: z.email(),
      password: z.string().min(1).max(1024),
      remember: z.boolean().default(false),
    }),
    await readBody(event),
  )
  let valid = false
  try {
    valid = await verifyMailLogin(body.email, body.password)
  } catch {
    /* generic response avoids leaking account details */
  }
  if (!valid) {
    throw createError({ statusCode: 401, message: 'Mail login failed. Check your email and password.' })
  }
  const account = registerAccount({
    ...instanceConnections().mail,
    user: body.email.toLowerCase(),
    password: body.password,
  })
  createSession(event, account, body.remember)
  startAccountLive(account.id)
  event.waitUntil(
    withAccount(account.id, () =>
      Promise.allSettled(
        ['sync:mail', 'sync:dav', 'embeddings:process', 'ai:classify'].map(task => runAccountTask(task)),
      ),
    ),
  )
  return { email: account.email }
})
