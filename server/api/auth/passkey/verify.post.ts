import { z } from 'zod'
import { authenticationResponseSchema } from '../../../lib/passkey-schemas'
import { rateLimit } from '../../../lib/auth'
import { verifyPasskeyLogin } from '../../../lib/passkeys'
import { signedIn } from '../../../lib/sign-in'
export default defineEventHandler(async event => {
  await rateLimit(event, 'passkey', 30)
  const body = validateInput(
    z.object({
      challengeId: z.string().min(1).max(128),
      response: authenticationResponseSchema,
    }),
    await readBody(event),
  )
  const account = await verifyPasskeyLogin(body.challengeId, body.response)
  return await signedIn(event, account)
})
