import { z } from 'zod'
import { bundleCounts } from '../../lib/tags'
import { rolePaths } from '../../lib/mail-collections'

export default defineEventHandler(event => {
  const input = validateInput(
    z.object({
      folder: z.string().max(1000).optional(),
      collection: z.enum(['sent', 'junk', 'trash', 'archive', 'drafts', 'outbox']).optional(),
    }),
    getQuery(event),
  )
  return {
    counts: bundleCounts(
      input.collection
        ? {
            folders: rolePaths(input.collection),
            excludeDraftCopies: input.collection === 'drafts' || input.collection === 'outbox',
          }
        : input,
    ),
  }
})
