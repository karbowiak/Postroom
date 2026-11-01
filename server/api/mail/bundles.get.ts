import { z } from 'zod'
import { bundleCounts } from '../../lib/tags'
import { rolePaths } from '../../lib/mail-collections'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      folder: z.string().max(1000).optional(),
      collection: z.enum(['sent', 'junk', 'trash', 'archive', 'drafts', 'outbox']).optional(),
    }),
    getQuery(event),
  )
  return {
    counts: await bundleCounts(
      input.collection
        ? {
            folders: await rolePaths(input.collection),
            excludeDraftCopies: input.collection === 'drafts' || input.collection === 'outbox',
          }
        : input,
    ),
  }
})
