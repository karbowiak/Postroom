import { z } from 'zod'
import { currentAccount } from '../../../../lib/accounts'
import { recordAudit } from '../../../../lib/audit'
import { updateUser } from '../../../../lib/users'
export default defineEventHandler(async event => {
  const change = validateInput(
    z.object({ role: z.enum(['admin', 'user']).optional(), disabled: z.boolean().optional() }),
    await readBody(event),
  )
  const actor = (await currentAccount())!.id
  const id = getRouterParam(event, 'id')!
  await updateUser(actor, id, change)
  if (change.role) {
    await recordAudit(actor, 'user.role', id, change.role === 'admin' ? 'Administrator' : 'Member')
  }
  if (change.disabled !== undefined) {
    await recordAudit(actor, change.disabled ? 'user.disable' : 'user.enable', id)
  }
  return { ok: true }
})
