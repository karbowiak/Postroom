import { mailActionSchema, executeMailAction } from '../../lib/mail-actions'
import { rateLimit } from '../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-actions', 180, 60000)
  return await executeMailAction(validateInput(mailActionSchema, await readBody(event)))
})
