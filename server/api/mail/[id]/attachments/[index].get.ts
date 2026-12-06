import { z } from 'zod'
import { fetchAttachment } from '../../../../lib/mail-fetch'
import { attachmentHeaders } from '../../../../lib/attachment-preview'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const index = validateInput(z.coerce.number().int().nonnegative(), getRouterParam(event, 'index'))
  const { preview } = validateInput(z.object({ preview: z.enum(['1']).optional() }), getQuery(event))
  const attachment = await fetchAttachment(id, index)
  const headers = attachmentHeaders(attachment.filename, attachment.content, preview === '1')
  if (!headers) throw createError({ statusCode: 415, message: 'This file cannot be previewed.' })
  setHeaders(event, headers)
  return attachment.content
})
