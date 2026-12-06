import { z } from 'zod'
import { retryFailedWork } from '../../lib/work-retry'
import { workKinds } from '../../../shared/work-items'
const retryBody = z.object({ kind: z.enum(workKinds) })

export default defineEventHandler(async event => {
  const raw = await readRawBody(event)
  const kind = raw ? validateInput(retryBody, await readBody(event, { strict: true })).kind : 'embed'
  return { retried: await retryFailedWork(kind) }
})
