import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { signedIn } from '../../lib/sign-in'
import { completeSecondFactor } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'second-factor', 20)
  const body = validateInput(
    z.object({ challenge: z.string().min(1).max(128), code: z.string().trim().min(6).max(32) }),
    await readBody(event),
  )
  const { account, remember } = await completeSecondFactor(body.challenge, body.code)
  return await signedIn(event, account, remember)
})
