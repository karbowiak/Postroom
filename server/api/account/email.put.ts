import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { rateLimit } from '../../lib/auth'
import { recordAudit } from '../../lib/audit'
import { changeEmail, emailSchema } from '../../lib/users'
export default defineEventHandler(async event => {
  await rateLimit(event, 'email-change', 10)
  const body = validateInput(
    z.object({ email: emailSchema, password: z.string().min(1).max(1024) }),
    await readBody(event),
  )
  const account = (await currentAccount())!
  await changeEmail(account.id, body.password, body.email)
  await recordAudit(account.id, 'account.email', account.id, `${account.email} → ${body.email}`)
  return { email: body.email }
})
