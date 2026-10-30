import { validateAuthorization, issueCode } from '../../lib/oauth'
import { requireSession } from '../../lib/auth'
export default defineEventHandler(async event => ({
  redirect: issueCode(validateAuthorization(await readBody(event)), requireSession(event).accountId),
}))
