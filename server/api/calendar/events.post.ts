import { rateLimit } from '../../lib/auth'
import { createEvent, eventCreateSchema } from '../../lib/calendar-write'
export default defineEventHandler(async event => {
  rateLimit(event, 'calendar-write', 120, 60_000)
  const body = validateInput(eventCreateSchema, await readBody(event))
  return { event: await createEvent(body) }
})
