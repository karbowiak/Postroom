import { validateAuthorization } from '../../lib/oauth'
import { noteMcpOAuthClient } from '../../lib/mcp-http-log'
export default defineEventHandler(async event => {
  const authorization = await validateAuthorization(getQuery(event))
  noteMcpOAuthClient(event, authorization.client_id)
  return sendRedirect(
    event,
    `/oauth/consent?${new URLSearchParams(getQuery(event) as Record<string, string>)}`,
  )
})
