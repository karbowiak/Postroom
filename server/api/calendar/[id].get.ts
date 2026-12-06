import { z } from 'zod'
import { calendarOccurrence } from '../../lib/calendar-expansion'
export default defineEventHandler(async event => {
  const id = validateInput(
    z
      .string()
      .regex(/^\d+:.+/)
      .max(200),
    getRouterParam(event, 'id'),
  )
  return await calendarOccurrence(id)
})
