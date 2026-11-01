import { currentAccount, authDb } from '../../../lib/accounts'
import { recordAudit } from '../../../lib/audit'
import { revokeInvite } from '../../../lib/users'
export default defineEventHandler(async event => {
  const id = getRouterParam(event, 'id')!
  const invite = await authDb()
    .prepare('SELECT email FROM invites WHERE token_hash=?')
    .get<{ email: string | null }>(id)
  if (!(await revokeInvite(id))) {
    throw createError({ statusCode: 404, message: 'Invite not found or already used.' })
  }
  await recordAudit(
    (await currentAccount())!.id,
    'invite.revoke',
    null,
    invite?.email || 'Anyone with the link',
  )
  return { ok: true }
})
