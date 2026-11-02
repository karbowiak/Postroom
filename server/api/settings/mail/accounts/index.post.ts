import { addMailAccount, mailAccountSchema } from '../../../../lib/mail-account-settings'
import { rateLimit } from '../../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-connect', 10)
  return await addMailAccount(validateInput(mailAccountSchema, await readBody(event)))
})
