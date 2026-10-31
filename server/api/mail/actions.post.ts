import { mailActionSchema, executeMailAction } from '../../lib/mail-actions'
import { rateLimit } from '../../lib/auth'
export default defineEventHandler(async event => {
  rateLimit(event, 'mail-actions', 180, 60_000)
  return executeMailAction(validateInput(mailActionSchema, await readBody(event)))
})
