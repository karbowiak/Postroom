import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { rateLimit } from '../../lib/auth'
import { changePassword, passwordSchema } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'password-change', 10)
  const body = validateInput(
    z.object({ current: z.string().max(1024).optional(), password: passwordSchema }),
    await readBody(event),
  )
  await changePassword((await currentAccount())!.id, event.context.sessionHash as string, body)
  return { ok: true }
})
