import { z } from 'zod'
import { currentAccount } from '../../../../lib/accounts'
import { updateUser } from '../../../../lib/users'
export default defineEventHandler(async event => {
  const change = validateInput(
    z.object({ role: z.enum(['admin', 'user']).optional(), disabled: z.boolean().optional() }),
    await readBody(event),
  )
  const actor = (await currentAccount())!.id
  const id = getRouterParam(event, 'id')!
  await updateUser(actor, id, change)
  return { ok: true }
})
