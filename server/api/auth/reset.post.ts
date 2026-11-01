import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { completeReset } from '../../lib/password-resets'
import { passwordSchema } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'reset', 30)
  const body = validateInput(
    z.object({ token: z.string().min(1).max(128), password: passwordSchema }),
    await readBody(event),
  )
  return await completeReset(body.token, body.password)
})
