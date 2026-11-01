import { z } from 'zod'
import { calendarEvents } from '../../lib/dav'
export default defineEventHandler(async event => {
  const id = validateInput(
    z
      .string()
      .regex(/^\d+:.+/)
      .max(200),
    getRouterParam(event, 'id'),
  )
  const separator = id.indexOf(':')
  const objectId = Number(id.slice(0, separator))
  const timestamp = id.slice(separator + 1)
  const center = new Date(
    timestamp.length === 10
      ? timestamp + 'T00:00:00Z'
      : /[zZ]$/.test(timestamp)
        ? timestamp
        : timestamp + 'Z',
  )
  if (!Number.isFinite(+center)) throw createError({ statusCode: 400, message: 'Invalid event timestamp' })
  const result = await calendarEvents(
    new Date(+center - 3 * 86400000).toISOString(),
    new Date(+center + 3 * 86400000).toISOString(),
    '',
    undefined,
    1000,
    0,
    objectId,
  )
  const entry = result.events.find(item => item.id === id)
  if (!entry) throw createError({ statusCode: 404, message: 'Event not found' })
  return entry
})
