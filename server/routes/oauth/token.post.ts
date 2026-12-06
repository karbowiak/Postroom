import { exchangeTokens } from '../../lib/oauth'
import { rateLimit } from '../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'oauth-token', 100, 60000)
  try {
    return await exchangeTokens(await readBody(event))
  } catch (error) {
    setResponseStatus(event, 400)
    const message = error instanceof Error ? error.message : ''
    return {
      error: ['invalid_client', 'invalid_grant', 'invalid_target', 'unsupported_grant_type'].includes(message)
        ? message
        : 'invalid_request',
    }
  }
})
