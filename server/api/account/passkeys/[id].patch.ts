import { z } from 'zod'
import { currentAccount } from '../../../lib/accounts'
import { renamePasskey } from '../../../lib/passkeys'
export default defineEventHandler(async event => {
  const { name } = validateInput(z.object({ name: z.string().trim().max(80) }), await readBody(event))
  if (!(await renamePasskey((await currentAccount())!.id, getRouterParam(event, 'id')!, name))) {
    throw createError({ statusCode: 404, message: 'Passkey not found.' })
  }
  return { ok: true }
})
