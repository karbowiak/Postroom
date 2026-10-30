import { authDb, digest } from '../../lib/accounts'
export default defineEventHandler(event => {
  const token = getCookie(event, 'imapmcp_session')
  if (token) authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(token))
  deleteCookie(event, 'imapmcp_session', { path: '/' })
  return { ok: true }
})
