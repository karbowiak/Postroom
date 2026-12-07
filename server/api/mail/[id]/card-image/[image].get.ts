import { z } from 'zod'
import { mailCardMap } from '../../../../lib/mail-card-images'
import { mailCardPhoto } from '../../../../lib/mail-card-photos'

const mapId = /^[a-f0-9]{64}$/
const photoId = /^(?:0|[1-9]\d{0,8})-[a-f0-9]{16}$/

export default defineEventHandler(async event => {
  const messageId = positiveIntegerParam(event)
  const id = validateInput(
    z.union([z.string().regex(mapId), z.string().regex(photoId)]),
    getRouterParam(event, 'image'),
  )
  const site = getHeader(event, 'sec-fetch-site')
  if (
    site === 'cross-site' ||
    site === 'same-site' ||
    getHeader(event, 'sec-purpose')?.includes('prefetch')
  ) {
    throw createError({ statusCode: 404 })
  }
  const image = await (mapId.test(id) ? mailCardMap(messageId, id) : mailCardPhoto(messageId, id))
  if (!image) throw createError({ statusCode: 404 })
  setHeaders(event, {
    'Content-Type': 'image/webp',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  return image
})
