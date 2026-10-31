import { getRequestWebStream, createError, type H3Event } from 'h3'
export async function limitedJson(event: H3Event, limit = 2 * 1024 * 1024): Promise<unknown> {
  const reader = getRequestWebStream(event)?.getReader()
  if (!reader) return {}
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw createError({ statusCode: 413, message: 'The request is too large.' })
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw createError({ statusCode: 400, message: 'Invalid JSON body.' })
  }
}
