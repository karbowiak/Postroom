import { z } from 'zod'
import { renderMail, setSenderAllowed } from '../../../lib/mail-render/cache'
import { publishEvent } from '../../../lib/events'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const { allow } = validateInput(z.object({ allow: z.boolean() }).strict(), await readBody(event))
  await rateLimit(event, 'mail-sender-policy', 60)
  const mail = await renderMail(id)
  if (!mail.senderAddress) {
    throw createError({ statusCode: 400, message: 'Always allow requires one unambiguous sender address.' })
  }
  await setSenderAllowed(mail.senderAddress, allow)
  await publishEvent('settings', { section: 'mail-rendering' })
  return { senderAddress: mail.senderAddress, alwaysAllowed: allow }
})
