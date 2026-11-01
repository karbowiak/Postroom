import { z } from 'zod'
import { mailSource } from '../../../lib/mail-source'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  setHeaders(event, {
    'Content-Type': 'message/rfc822',
    'Content-Disposition': `attachment; filename="message-${id}.eml"`,
  })
  return await mailSource(id)
})
