import { z } from 'zod'
import { fetchAttachment } from '../../../../lib/mail'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const index = validateInput(z.coerce.number().int().nonnegative(), getRouterParam(event, 'index'))
  const attachment = await fetchAttachment(id, index)
  setHeaders(event, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename || 'attachment')}`,
  })
  return attachment.content
})
