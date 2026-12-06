import { removeGroupwareAccount } from '../../../../../lib/connections'
/** Removes the account and what Postroom cached from it; nothing on the server changes. */
export default defineEventHandler(async event => {
  await removeGroupwareAccount(positiveIntegerParam(event))
  return { ok: true }
})
