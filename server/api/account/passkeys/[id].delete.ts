import { currentAccount } from '../../../lib/accounts'
import { deletePasskey } from '../../../lib/passkeys'
export default defineEventHandler(async event => {
  if (!(await deletePasskey((await currentAccount())!.id, getRouterParam(event, 'id')!))) {
    throw createError({ statusCode: 404, message: 'Passkey not found.' })
  }
  return { ok: true }
})
