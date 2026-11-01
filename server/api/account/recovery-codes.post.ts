import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { rateLimit } from '../../lib/auth'
import { confirmIdentity, regenerateRecoveryCodes } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'totp', 20)
  const body = validateInput(
    z.object({ password: z.string().max(1024).optional(), code: z.string().max(32).optional() }),
    await readBody(event),
  )
  const id = (await currentAccount())!.id
  await confirmIdentity(id, body)
  return { recoveryCodes: await regenerateRecoveryCodes(id) }
})
