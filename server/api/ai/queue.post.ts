import { z } from 'zod'
import { runAccountTask } from '../../lib/account-tasks'
import { enqueueClassification, queueRecentMail } from '../../lib/ai'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.union([
      z.object({ messageIds: z.array(z.number().int().positive()).min(1).max(100) }).strict(),
      z.object({ recent: z.number().int().min(1).max(250) }).strict(),
    ]),
    await readBody(event),
  )
  const result =
    'messageIds' in input
      ? await enqueueClassification(input.messageIds)
      : await queueRecentMail(input.recent)
  event.waitUntil(runAccountTask('ai:classify'))
  return result
})
