import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { resetByToken } from '../../lib/password-resets'
export default defineEventHandler(async event => {
  await rateLimit(event, 'reset', 30)
  const { token } = validateInput(z.object({ token: z.string().min(1).max(128) }), getQuery(event))
  const reset = await resetByToken(token)
  return reset ? { valid: true, email: reset.email, clearsTwoStep: !!reset.clear_two_step } : { valid: false }
})
