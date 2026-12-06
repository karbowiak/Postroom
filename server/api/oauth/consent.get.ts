import { validateAuthorization } from '../../lib/oauth'
import { requireSession } from '../../lib/auth'
import { getMcpAccess } from '../../lib/mcp-access'
export default defineEventHandler(async event => {
  const request = await validateAuthorization(getQuery(event))
  return {
    clientName: request.clientName,
    redirectUri: request.redirect_uri,
    scopes: request.scope.split(' '),
    mcpEnabled: (await getMcpAccess((await requireSession(event)).accountId)).enabled,
  }
})
