import { authDb as db, digest as hash } from '../../lib/accounts'
export default defineEventHandler(async event => {
  const body = await readBody(event)
  if (typeof body?.token === 'string') {
    const row = (await db()
      .prepare('SELECT grant_id FROM oauth_tokens WHERE token_hash=?')
      .get(hash(body.token))) as
      | {
          grant_id: string
        }
      | undefined
    if (row) await db().prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(row.grant_id)
  }
  return {}
})
