import { setHeaders } from 'h3'
import { exchangeTokens } from '../../lib/oauth'
import { rateLimit } from '../../lib/auth'
import { mcpAccessOff } from '../../lib/mcp-access'
import { noteMcpOAuthClient, noteOAuthGrantType, noteOAuthScopes } from '../../lib/mcp-http-log'

const grantErrors = [
  'invalid_client',
  'invalid_grant',
  'invalid_request',
  'invalid_target',
  'invalid_scope',
  'unsupported_grant_type',
]

export default defineEventHandler(async event => {
  setHeaders(event, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
  await rateLimit(event, 'oauth-token', 100, 60000)
  try {
    const body = await readBody<{ client_id?: string; grant_type?: string } | null>(event)
    noteOAuthGrantType(event, body?.grant_type)
    const tokens = await exchangeTokens(body)
    if (body?.client_id) noteMcpOAuthClient(event, body.client_id)
    noteOAuthScopes(event, 'oauthGrantedScopes', tokens.scope)
    return tokens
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
