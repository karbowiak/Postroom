import { currentAccount } from '../../../../lib/accounts'
import { recordAudit } from '../../../../lib/audit'
import { deleteUser } from '../../../../lib/users'
export default defineEventHandler(async event => {
  const actor = (await currentAccount())!.id
  const id = getRouterParam(event, 'id')!
  // Recorded first, while the target's email can still be looked up.
  await recordAudit(actor, 'user.delete', id)
  await deleteUser(actor, id)
  return { ok: true }
})
