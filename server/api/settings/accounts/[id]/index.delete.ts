import { z } from 'zod'
import { removeConnectedAccount } from '../../../../lib/connected-accounts'
/** Removes the account and what Postroom stored for it; nothing on the servers changes. */
export default defineEventHandler(async event => {
  await removeConnectedAccount(validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id')))
  return { ok: true }
})
