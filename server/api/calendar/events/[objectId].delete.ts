import { z } from 'zod'
import { rateLimit } from '../../../lib/auth'
import { deleteEvent } from '../../../lib/calendar-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'calendar-write', 120, 60000)
  const objectId = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'objectId'))
  const { occurrence } = validateInput(
    z.object({ occurrence: z.string().max(40).optional() }),
    getQuery(event),
  )
  return await deleteEvent(objectId, occurrence)
})
