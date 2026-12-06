import { z } from 'zod'
import { createDraft } from '../../../lib/mail-draft-create'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-drafts', 60, 60000)
  const input = validateInput(
    z
      .object({
        mode: z.enum(['new', 'reply', 'reply-all', 'forward']).default('new'),
        messageId: z.number().int().positive().optional(),
        id: z.string().uuid().optional(),
      })
      .strict(),
    await readBody(event),
  )
  return await createDraft(input.mode, input.messageId, input.id)
})
