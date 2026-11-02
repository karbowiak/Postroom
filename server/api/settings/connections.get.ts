import { z } from 'zod'
import { connectionSettings } from '../../lib/connections'
import { inMailAccountScope } from '../../lib/mail-accounts'
/** The connection settings of one mail account (the default one without a choice). */
export default defineEventHandler(async event => {
  const { mailAccountId } = validateInput(
    z.object({ mailAccountId: z.coerce.number().int().positive().optional() }),
    getQuery(event),
  )
  return await inMailAccountScope(mailAccountId, connectionSettings)
})
