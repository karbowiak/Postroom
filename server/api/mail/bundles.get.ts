import { z } from 'zod'
import { bundleCounts } from '../../lib/tags'
import { roleMailboxIds } from '../../lib/mail-collections'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      folder: z.string().max(1000).optional(),
      mailAccountId: z.coerce.number().int().positive().optional(),
      collection: z.enum(['sent', 'junk', 'trash', 'archive', 'drafts', 'outbox']).optional(),
    }),
    getQuery(event),
  )
  return {
    counts: await bundleCounts(
      input.collection
        ? {
            mailboxIds: await roleMailboxIds(input.collection, input.mailAccountId),
            excludeDraftCopies: input.collection === 'drafts' || input.collection === 'outbox',
          }
        : input,
    ),
  }
})
