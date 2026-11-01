import { z } from 'zod'
import { contactPhoto } from '../../../lib/dav'
export default defineEventHandler(async event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const photo = await contactPhoto(id)
  if (!photo) throw createError({ statusCode: 404, message: 'No photo' })
  // Private, and revalidated against the vCard's etag so an edited photo shows up straight away.
  const etag = `"photo-${id}-${(photo.etag || '').replace(/\W/g, '')}"`
  if (getRequestHeader(event, 'if-none-match') === etag) {
    setResponseStatus(event, 304)
    return null
  }
  setResponseHeaders(event, {
    'Content-Type': photo.type,
    'Cache-Control': 'private, no-cache',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  })
  return photo.bytes
})
