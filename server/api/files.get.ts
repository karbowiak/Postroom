import { z } from 'zod'
import { listMailFiles } from '../lib/mail-files'
import { mailFileFolders, mailFileKinds, mailFileSorts } from '../../shared/mail-files'
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      query: z.string().trim().max(200).optional(),
      kind: z.enum(mailFileKinds).optional(),
      after: day.optional(),
      before: day.optional(),
      person: z.string().trim().max(200).optional(),
      mailAccountId: z.coerce.number().int().positive().optional(),
      folder: z.enum(mailFileFolders).optional(),
      direction: z.enum(['received', 'sent']).optional(),
      sort: z.enum(mailFileSorts).optional(),
      order: z.enum(['asc', 'desc']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    }),
    getQuery(event),
  )
  return await listMailFiles(input)
})
