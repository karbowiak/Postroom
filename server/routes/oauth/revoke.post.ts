import { revokeOAuthToken } from '../../lib/oauth-grants'
import { noteMcpOAuthClient, noteOAuthRevokedTokenKind } from '../../lib/mcp-http-log'
export default defineEventHandler(async event => {
  const body = await readBody(event)
  if (typeof body?.token === 'string') {
    const revoked = await revokeOAuthToken(body.token)
    if (revoked) {
      noteMcpOAuthClient(event, revoked.clientId)
      noteOAuthRevokedTokenKind(event, revoked.kind)
    }
  }
  return {}
})
