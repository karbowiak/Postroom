import { z } from 'zod'
import { rateLimit } from '../../../lib/auth'
import { eventPatchSchema, updateEvent } from '../../../lib/calendar-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'calendar-write', 120, 60000)
  const objectId = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'objectId'))
  const patch = validateInput(eventPatchSchema, await readBody(event))
  return { event: await updateEvent(objectId, patch) }
})
