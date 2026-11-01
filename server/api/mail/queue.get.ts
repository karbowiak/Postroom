import { z } from 'zod'
import { mailQueue } from '../../lib/mail-queue'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      queue: z.enum(['drafts', 'outbox']),
      offset: z.coerce.number().int().nonnegative().default(0),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      query: z.string().max(1000).default(''),
      tagId: z.coerce.number().int().positive().optional(),
    }),
    getQuery(event),
  )
  return await mailQueue(input.queue, input.offset, input.limit, input.query, input.tagId)
})
