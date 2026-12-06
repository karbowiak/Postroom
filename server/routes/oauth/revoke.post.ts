import { authDb as db, digest as hash } from '../../lib/accounts'
import { noteMcpOAuthClient, noteOAuthRevokedTokenKind } from '../../lib/mcp-http-log'
export default defineEventHandler(async event => {
  const body = await readBody(event)
  if (typeof body?.token === 'string') {
    const row = await db()
      .prepare('SELECT grant_id,client_id,kind FROM oauth_tokens WHERE token_hash=?')
      .get<{ grant_id: string; client_id: string; kind: string }>(hash(body.token))
    if (row) {
      await db().prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(row.grant_id)
      noteMcpOAuthClient(event, row.client_id)
      noteOAuthRevokedTokenKind(event, row.kind)
    }
  }
  return {}
})
