import { z } from 'zod'
import { inspectMail } from '../../../lib/mail-source'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(event => {
  rateLimit(event, 'mail-inspect', 60)
  return inspectMail(validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id')))
})
