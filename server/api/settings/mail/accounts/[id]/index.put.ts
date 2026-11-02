import { z } from 'zod'
import { editMailAccount, mailAccountSchema } from '../../../../../lib/mail-account-settings'
import { rateLimit } from '../../../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-connect', 10)
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  return await editMailAccount(id, validateInput(mailAccountSchema, await readBody(event)))
})
