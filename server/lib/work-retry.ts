import { queueAccountJob } from './background-jobs'
import { publishEvent } from './events'
import { retryWork, type WorkKind } from './work-items'

/** The job that drains each kind, woken after a retry so the work starts now; pushes poll. */
const drains = { embed: 'embeddings:process', classify: 'ai:classify', mirror: 'mail:keywords' } as const
const topics = { embed: 'embeddings', classify: 'classification', mirror: 'tags', notify: 'queue' } as const

/** Starts one kind's failed items over and wakes the job that drains them. */
export async function retryFailedWork(kind: WorkKind) {
  const retried = await retryWork(kind)
  if (retried) {
    if (kind !== 'notify') await queueAccountJob(drains[kind])
    await publishEvent(topics[kind], { state: 'queued', count: retried })
  }
  return retried
}
