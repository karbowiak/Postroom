import { z } from 'zod'
import { currentAccount } from '../../../lib/accounts'
import { rateLimit } from '../../../lib/auth'
import { enableTotp } from '../../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'totp', 20)
  const { code } = validateInput(z.object({ code: z.string().trim().min(6).max(12) }), await readBody(event))
  return { recoveryCodes: await enableTotp((await currentAccount())!.id, code, event.context.sessionHash) }
})
