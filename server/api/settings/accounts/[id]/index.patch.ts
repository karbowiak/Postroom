import { z } from 'zod'
import { renameConnectedAccount } from '../../../../lib/connected-accounts'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const { label } = validateInput(z.object({ label: z.string().trim().max(100) }), await readBody(event))
  await renameConnectedAccount(id, label)
  return { ok: true }
})
