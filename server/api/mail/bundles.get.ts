import { z } from 'zod'
import { mailCollectionNames } from '../../../shared/mail-folders'
import { collectionBundleCounts } from '../../lib/mail-collections'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      folder: z.string().max(1000).optional(),
      mailAccountId: z.coerce.number().int().positive().optional(),
      collection: z.enum(mailCollectionNames).optional(),
    }),
    getQuery(event),
  )
  return { counts: await collectionBundleCounts(input) }
})
