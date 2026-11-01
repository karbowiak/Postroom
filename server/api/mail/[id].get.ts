import { z } from 'zod'
import { getMail } from '../../lib/search'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const query = validateInput(
    z.object({
      offset: z.coerce.number().int().min(0).default(0),
      length: z.coerce.number().int().min(1).max(100000).default(20000),
    }),
    getQuery(event),
  )
  try {
    return await getMail(id, query.offset, query.length)
  } catch {
    throw createError({ statusCode: 404, message: 'Message not found' })
  }
})
