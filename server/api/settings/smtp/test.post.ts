import { z } from 'zod'
import { testSmtp } from '../../../lib/mail-compose'
import { inMailAccountScope } from '../../../lib/mail-accounts'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'smtp-test', 10)
  const { mailAccountId } = validateInput(
    z.object({ mailAccountId: z.coerce.number().int().positive().optional() }),
    getQuery(event),
  )
  return await inMailAccountScope(mailAccountId, testSmtp)
})
