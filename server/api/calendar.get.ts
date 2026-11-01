import { z } from 'zod'
import { calendarEvents } from '../lib/dav'
export default defineEventHandler(async event => {
  const p = validateInput(
    z.object({
      start: z.iso.datetime(),
      end: z.iso.datetime(),
      query: z.string().max(1000).default(''),
      calendarId: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }),
    getQuery(event),
  )
  return await calendarEvents(p.start, p.end, p.query, p.calendarId, p.limit, p.offset)
})
