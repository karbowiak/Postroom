import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { inviteByToken } from '../../lib/users'
/** Lets the sign-up form show who an invite is for before the person chooses a password. */
export default defineEventHandler(async event => {
  await rateLimit(event, 'invite', 30)
  const { token } = validateInput(z.object({ token: z.string().min(1).max(128) }), getQuery(event))
  const invite = await inviteByToken(token)
  return invite ? { valid: true, email: invite.email, role: invite.role } : { valid: false }
})
