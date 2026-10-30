import { z } from 'zod'
import { getMail } from '../../lib/search'
export default defineEventHandler(event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const query = validateInput(
    z.object({
      offset: z.coerce.number().int().min(0).default(0),
      length: z.coerce.number().int().min(1).max(100_000).default(20_000),
    }),
    getQuery(event),
  )
  try {
    return getMail(id, query.offset, query.length)
  } catch {
    throw createError({ statusCode: 404, message: 'Message not found' })
  }
})
