import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { signedIn } from '../../lib/sign-in'
import { emailSchema, passwordSchema, registerUser } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'register', 10)
  const body = validateInput(
    z.object({
      email: emailSchema,
      name: z.string().trim().max(120).default(''),
      password: passwordSchema,
      invite: z.string().max(128).optional(),
      remember: z.boolean().default(false),
    }),
    await readBody(event),
  )
  const account = await registerUser(body)
  return await signedIn(event, account, body.remember)
})
