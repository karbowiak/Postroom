import { saveSmtp, smtpSchema } from '../../lib/connections'
export default defineEventHandler(async event => saveSmtp(validateInput(smtpSchema, await readBody(event))))
