import { z } from 'zod'
import { fetchAttachment } from '../../../../lib/mail-fetch'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const index = validateInput(z.coerce.number().int().nonnegative(), getRouterParam(event, 'index'))
  const attachment = await fetchAttachment(id, index)
  setHeaders(event, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename || 'attachment')}`,
  })
  return attachment.content
})
