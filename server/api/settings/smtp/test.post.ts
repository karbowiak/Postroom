import { testSmtp } from '../../../lib/mail-compose'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(event => {
  rateLimit(event, 'smtp-test', 10)
  return testSmtp()
})
