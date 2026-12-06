import { currentAccount } from '../../../../lib/accounts'
import { deleteUser } from '../../../../lib/users'
export default defineEventHandler(async event => {
  const actor = (await currentAccount())!.id
  const id = getRouterParam(event, 'id')!
  await deleteUser(actor, id)
  return { ok: true }
})
