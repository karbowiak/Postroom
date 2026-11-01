import { revokeInvite } from '../../../lib/users'
export default defineEventHandler(async event => {
  if (!(await revokeInvite(getRouterParam(event, 'id')!))) {
    throw createError({ statusCode: 404, message: 'Invite not found or already used.' })
  }
  return { ok: true }
})
