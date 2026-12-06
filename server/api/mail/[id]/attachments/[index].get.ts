import { z } from 'zod'
import { fetchAttachment } from '../../../../lib/mail'
import { attachmentDisposition } from '../../../../lib/mail-render/media'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const index = validateInput(z.coerce.number().int().nonnegative(), getRouterParam(event, 'index'))
  const attachment = await fetchAttachment(id, index)
  setHeaders(event, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': attachmentDisposition(attachment.filename || 'attachment'),
  })
  return attachment.content
})
