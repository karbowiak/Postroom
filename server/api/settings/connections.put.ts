import { z } from 'zod'
import { saveSmtp, smtpSchema } from '../../lib/connections'
import { inMailAccountScope } from '../../lib/mail-accounts'
export default defineEventHandler(async event => {
  const { mailAccountId } = validateInput(
    z.object({ mailAccountId: z.coerce.number().int().positive().optional() }),
    getQuery(event),
  )
  const input = validateInput(smtpSchema, await readBody(event))
  return await inMailAccountScope(mailAccountId, async () => await saveSmtp(input))
})
