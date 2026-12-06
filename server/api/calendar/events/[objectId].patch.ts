import { rateLimit } from '../../../lib/auth'
import { eventPatchSchema, updateEvent } from '../../../lib/calendar-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'calendar-write', 120, 60000)
  const objectId = positiveIntegerParam(event, 'objectId')
  const patch = validateInput(eventPatchSchema, await readBody(event))
  return { event: await updateEvent(objectId, patch) }
})
