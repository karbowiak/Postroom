import { z } from 'zod'
import { queueSend } from '../../../../lib/mail-compose'
import { rateLimit } from '../../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-send', 30, 60000)
  const { revision } = validateInput(
    z.object({ revision: z.number().int().positive() }).strict(),
    await readBody(event),
  )
  return await queueSend(validateInput(z.string().uuid(), getRouterParam(event, 'id')), revision)
})
