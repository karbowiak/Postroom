import { z } from 'zod'
import type { AuthenticationResponseJSON } from '@simplewebauthn/server'
import { rateLimit } from '../../../lib/auth'
import { verifyPasskeyLogin } from '../../../lib/passkeys'
import { signedIn } from '../../../lib/sign-in'
export default defineEventHandler(async event => {
  await rateLimit(event, 'passkey', 30)
  const body = validateInput(
    z.object({
      challengeId: z.string().min(1).max(128),
      response: z.looseObject({ id: z.string().min(1).max(1024) }),
      remember: z.boolean().default(false),
    }),
    await readBody(event),
  )
  const account = await verifyPasskeyLogin(
    body.challengeId,
    body.response as unknown as AuthenticationResponseJSON,
  )
  return await signedIn(event, account, body.remember)
})
