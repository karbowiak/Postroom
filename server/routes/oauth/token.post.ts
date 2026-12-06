import { exchangeTokens } from '../../lib/oauth'
import { rateLimit } from '../../lib/auth'
import { mcpAccessOff } from '../../lib/mcp-access'

const grantErrors = [
  'invalid_client',
  'invalid_grant',
  'invalid_request',
  'invalid_target',
  'invalid_scope',
  'unsupported_grant_type',
]

export default defineEventHandler(async event => {
  await rateLimit(event, 'oauth-token', 100, 60000)
  try {
    return await exchangeTokens(await readBody(event))
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message === mcpAccessOff) {
      setResponseStatus(event, 403)
      return { error: 'access_denied', error_description: message }
    }
    if (!grantErrors.includes(message)) throw error
    setResponseStatus(event, 400)
    return { error: message }
  }
})
