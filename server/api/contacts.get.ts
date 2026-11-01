import { z } from 'zod'
import { listContacts } from '../lib/dav'
export default defineEventHandler(async event => {
  const p = validateInput(
    z.object({
      query: z.string().max(1000).default(''),
      limit: z.coerce.number().int().min(1).max(500).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }),
    getQuery(event),
  )
  return await listContacts(p.query, p.limit, p.offset)
})
