import { z } from 'zod'
import { moveDraftToAccount } from '../../../../lib/mail-draft-sync'
/** Sends the draft from another mail account (the composer's From). */
export default defineEventHandler(async event => {
  const id = validateInput(z.string().uuid(), getRouterParam(event, 'id'))
  const input = validateInput(
    z.object({ mailAccountId: z.number().int().positive(), revision: z.number().int().min(0) }),
    await readBody(event),
  )
  return await moveDraftToAccount(id, input.mailAccountId, input.revision)
})
