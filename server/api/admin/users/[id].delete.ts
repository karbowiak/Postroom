import { currentAccount } from '../../../lib/accounts'
import { deleteUser } from '../../../lib/users'
export default defineEventHandler(async event => {
  await deleteUser((await currentAccount())!.id, getRouterParam(event, 'id')!)
  return { ok: true }
})
