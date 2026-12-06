import { rateLimit } from '../../lib/auth'
import { registerOAuthClient } from '../../lib/oauth-clients'

export default defineEventHandler(async event => {
  await rateLimit(event, 'oauth-register', 30, 3600000)
  const client = await registerOAuthClient(await readBody(event))
  setResponseStatus(event, client.error ? 400 : 201)
  return client
})
