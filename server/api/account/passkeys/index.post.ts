import { z } from 'zod'
import { registrationResponseSchema } from '../../../lib/passkey-schemas'
import { currentAccount } from '../../../lib/accounts'
import { rateLimit } from '../../../lib/auth'
import { registerPasskey } from '../../../lib/passkeys'
export default defineEventHandler(async event => {
  await rateLimit(event, 'passkey-register', 20)
  const body = validateInput(
    z.object({
      challengeId: z.string().min(1).max(128),
      name: z.string().trim().max(80).default(''),
      response: registrationResponseSchema,
    }),
    await readBody(event),
  )
  await registerPasskey((await currentAccount())!.id, body.challengeId, body.response, body.name)
  return { ok: true }
})
