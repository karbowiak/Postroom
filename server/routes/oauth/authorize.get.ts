import { validateAuthorization } from '../../lib/oauth'
import { noteMcpOAuthClient, noteOAuthScopes } from '../../lib/mcp-http-log'
export default defineEventHandler(async event => {
  const authorization = await validateAuthorization(getQuery(event))
  noteMcpOAuthClient(event, authorization.client_id)
  noteOAuthScopes(event, 'oauthRequestedScopes', authorization.scope)
  return sendRedirect(
    event,
    `/oauth/consent?${new URLSearchParams(getQuery(event) as Record<string, string>)}`,
  )
})
