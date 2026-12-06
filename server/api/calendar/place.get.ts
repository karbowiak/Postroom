import { z } from 'zod'
import { eventPlace } from '../../lib/event-places'
export default defineEventHandler(async event => {
  const p = validateInput(z.object({ location: z.string().min(1).max(1000) }), getQuery(event))
  return await eventPlace(p.location)
})
