import { z } from 'zod'
import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import { currentAccount } from '../../../lib/accounts'
import { rateLimit } from '../../../lib/auth'
import { registerPasskey } from '../../../lib/passkeys'
export default defineEventHandler(async event => {
  await rateLimit(event, 'passkey-register', 20)
  const body = validateInput(
    z.object({
      challengeId: z.string().min(1).max(128),
      name: z.string().trim().max(80).default(''),
      response: z.looseObject({ id: z.string().min(1).max(1024) }),
    }),
    await readBody(event),
  )
  await registerPasskey(
    (await currentAccount())!.id,
    body.challengeId,
    body.response as unknown as RegistrationResponseJSON,
    body.name,
  )
  return { ok: true }
})
