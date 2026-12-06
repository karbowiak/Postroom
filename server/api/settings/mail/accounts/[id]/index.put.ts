import { editMailAccount, mailAccountSchema } from '../../../../../lib/mail-account-settings'
import { rateLimit } from '../../../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-connect', 10)
  const id = positiveIntegerParam(event)
  return await editMailAccount(id, validateInput(mailAccountSchema, await readBody(event)))
})
