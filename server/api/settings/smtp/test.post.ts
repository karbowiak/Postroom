import { testSmtp } from '../../../lib/mail-compose'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'smtp-test', 10)
  return await testSmtp()
})
