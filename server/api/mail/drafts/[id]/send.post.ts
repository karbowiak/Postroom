import { z } from 'zod'
import { queueSend } from '../../../../lib/mail-compose'
import { rateLimit } from '../../../../lib/auth'
export default defineEventHandler(async event => {
  rateLimit(event, 'mail-send', 30, 60_000)
  const { revision } = validateInput(
    z.object({ revision: z.number().int().positive() }).strict(),
    await readBody(event),
  )
  return queueSend(validateInput(z.string().uuid(), getRouterParam(event, 'id')), revision)
})
