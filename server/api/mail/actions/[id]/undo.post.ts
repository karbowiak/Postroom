import { z } from 'zod'
import { undoMailAction } from '../../../../lib/mail-actions'
export default defineEventHandler(async event => {
  const { requestId } = validateInput(
    z.object({ requestId: z.string().uuid() }).strict(),
    await readBody(event),
  )
  return await undoMailAction(validateInput(z.string().uuid(), getRouterParam(event, 'id')), requestId)
})
