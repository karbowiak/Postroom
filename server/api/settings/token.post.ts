import { z } from 'zod'
import { rateLimit, requireSession } from '../../lib/auth'
import { createPersonalToken } from '../../lib/personal-token'
export default defineEventHandler(async event => {
  await rateLimit(event, 'personal-token', 10)
  const { accountId } = await requireSession(event)
  const input = validateInput(
    z
      .object({
        write: z.boolean().default(false),
        send: z.boolean().default(false),
        calendarWrite: z.boolean().default(false),
        contactsWrite: z.boolean().default(false),
      })
      .strict(),
    (await readBody(event)) || {},
  )
  return await createPersonalToken(accountId, input)
})
