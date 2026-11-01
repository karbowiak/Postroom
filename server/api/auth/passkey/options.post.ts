import { rateLimit } from '../../../lib/auth'
import { passkeyLoginOptions } from '../../../lib/passkeys'
export default defineEventHandler(async event => {
  await rateLimit(event, 'passkey', 30)
  return await passkeyLoginOptions()
})
