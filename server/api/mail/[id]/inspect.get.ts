import { inspectMail } from '../../../lib/mail-source'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-inspect', 60)
  return await inspectMail(positiveIntegerParam(event))
})
