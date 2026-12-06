import { mailSource } from '../../../lib/mail-source'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  setHeaders(event, {
    'Content-Type': 'message/rfc822',
    'Content-Disposition': `attachment; filename="message-${id}.eml"`,
  })
  return await mailSource(id)
})
