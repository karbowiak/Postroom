import { authDb as db, digest as hash } from '../../lib/accounts'
import { noteMcpOAuthClient } from '../../lib/mcp-http-log'
export default defineEventHandler(async event => {
  const body = await readBody(event)
  if (typeof body?.token === 'string') {
    const row = await db()
      .prepare('SELECT grant_id,client_id FROM oauth_tokens WHERE token_hash=?')
      .get<{ grant_id: string; client_id: string }>(hash(body.token))
    if (row) {
      noteMcpOAuthClient(event, row.client_id)
      await db().prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(row.grant_id)
    }
  }
  return {}
})
