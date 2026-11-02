import { z } from 'zod'
import { moveService } from '../../../../lib/connected-accounts'
/** Files a mail or groupware service under this connected account. */
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const body = validateInput(
    z.object({ kind: z.enum(['mail', 'groupware']), id: z.number().int().positive() }),
    await readBody(event),
  )
  await moveService(body.kind, body.id, id)
  return { ok: true }
})
