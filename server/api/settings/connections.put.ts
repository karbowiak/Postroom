import { saveSmtp, smtpSchema } from '../../lib/connections'
export default defineEventHandler(
  async event => await saveSmtp(validateInput(smtpSchema, await readBody(event))),
)
