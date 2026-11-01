import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { signedIn } from '../../lib/sign-in'
import { startSecondFactor, verifyPasswordLogin } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'login', 10)
  const body = validateInput(
    z.object({
      email: z.string().trim().min(1).max(320),
      password: z.string().min(1).max(1024),
      remember: z.boolean().default(false),
    }),
    await readBody(event),
  )
  const account = await verifyPasswordLogin(body.email, body.password)
  if (!account) throw createError({ statusCode: 401, message: 'Email or password is not correct.' })
  if (account.totp_enabled_at) {
    return { secondFactor: await startSecondFactor(account.id, body.remember) }
  }
  return await signedIn(event, account, body.remember)
})
