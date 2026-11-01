import { revokeSession } from '../../lib/browser-sessions'
export default defineEventHandler(async event => {
  await revokeSession(event)
  return { ok: true }
})
