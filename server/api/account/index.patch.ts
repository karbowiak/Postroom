import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { updateName } from '../../lib/users'
export default defineEventHandler(async event => {
  const { name } = validateInput(z.object({ name: z.string().trim().max(120) }), await readBody(event))
  await updateName((await currentAccount())!.id, name)
  return { ok: true }
})
