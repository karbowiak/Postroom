import { z } from 'zod'
import { retryFailedWork } from '../../lib/work-retry'
import { workKinds } from '../../../shared/work-items'
/** Starts failed work items over: one kind, or embeddings when no kind is named. */
export default defineEventHandler(async event => {
  const body = validateInput(
    z.object({ kind: z.enum(workKinds).default('embed') }),
    (await readBody(event).catch(() => undefined)) ?? {},
  )
  return { retried: await retryFailedWork(body.kind) }
})
