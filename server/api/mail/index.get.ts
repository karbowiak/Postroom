import { z } from 'zod'
import { searchMail } from '../../lib/search'
import { roleMailboxIds } from '../../lib/mail-collections'
export default defineEventHandler(async event => {
  const boolean = z
    .enum(['true', 'false'])
    .transform(v => v === 'true')
    .optional()
  const input = validateInput(
    z.object({
      query: z.string().max(1000).optional(),
      mode: z.enum(['keyword', 'semantic', 'hybrid']).optional(),
      folder: z.string().optional(),
      mailAccountId: z.coerce.number().int().positive().optional(),
      collection: z.enum(['sent', 'junk', 'trash', 'archive']).optional(),
      sender: z.string().optional(),
      after: z.iso.datetime().optional(),
      before: z.iso.datetime().optional(),
      unread: boolean,
      flagged: boolean,
      hasAttachments: boolean,
      tagId: z.coerce.number().int().positive().optional(),
      serverKeyword: z.string().max(128).optional(),
      review: boolean,
      limit: z.coerce.number().int().min(1).max(100).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }),
    getQuery(event),
  )
  return await searchMail({
    ...input,
    ...(input.collection
      ? { folder: undefined, mailboxIds: await roleMailboxIds(input.collection, input.mailAccountId) }
      : {}),
  })
})
