import { revokeSession } from '../../lib/browser-sessions'
export default defineEventHandler(event => {
  revokeSession(event)
  return { ok: true }
})
