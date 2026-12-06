import { defineEventHandler, getHeader, createError, sendNoContent } from 'h3'
import { z } from 'zod'
import { rateLimit } from '../lib/auth'

const report = z.object({
  'csp-report': z.object({
    'effective-directive': z.enum([
      'default-src',
      'script-src',
      'script-src-elem',
      'script-src-attr',
      'style-src',
      'style-src-elem',
      'style-src-attr',
      'img-src',
      'font-src',
      'connect-src',
      'worker-src',
      'manifest-src',
      'frame-src',
      'object-src',
      'base-uri',
      'form-action',
      'frame-ancestors',
      'media-src',
      'child-src',
    ]),
    'blocked-uri': z.string(),
  }),
})

export default defineEventHandler(async event => {
  if (getHeader(event, 'content-type')?.split(';')[0] !== 'application/csp-report') {
    throw createError({ statusCode: 415 })
  }
  await rateLimit(event, 'csp-report', 60, 60_000)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of event.node.req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > 16_384) throw createError({ statusCode: 413 })
    chunks.push(bytes)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw createError({ statusCode: 400 })
  }
  const result = report.safeParse(body)
  if (!result.success) throw createError({ statusCode: 400 })
  const violation = result.data['csp-report']
  const blocked = violation['blocked-uri']
  // Report only a fixed category. Even the URL path or a script sample can contain mail or credentials.
  const source = ['inline', 'eval', 'data', 'blob'].includes(blocked) ? blocked : 'resource'
  console.warn('[csp]', violation['effective-directive'], source)
  return sendNoContent(event)
})
