import { createError, getRequestHeader, readRawBody } from 'h3'
import { z } from 'zod'
import { retryFailedWork } from '../../lib/work-retry'
import { workKinds } from '../../../shared/work-items'

const retryBody = z.object({ kind: z.enum(workKinds) })

function retryKind(raw: string | undefined, contentType = '') {
  if (!raw) return 'embed'
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    const kinds = new URLSearchParams(raw).getAll('kind')
    return validateInput(z.tuple([retryBody.shape.kind]), kinds)[0]
  }
  let body: unknown = raw
  if (!contentType.startsWith('text/')) {
    try {
      body = JSON.parse(raw)
    } catch {
      throw createError({ statusCode: 400, message: 'Invalid JSON body' })
    }
  }
  return validateInput(retryBody, body).kind
}

export default defineEventHandler(async event => {
  const kind = retryKind(await readRawBody(event), getRequestHeader(event, 'content-type'))
  return { retried: await retryFailedWork(kind) }
})
