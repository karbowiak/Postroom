import { rateLimit } from '../../../lib/auth'
import { inspectMailSignatures } from '../../../lib/mail-openpgp/service'

export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-openpgp', 30)
  return await inspectMailSignatures(positiveIntegerParam(event))
})
