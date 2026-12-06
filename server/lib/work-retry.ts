import { mailPreferences } from './mail-preferences'
import { transaction } from './db'
import { publishEvent } from './events'
import { retryWork, type WorkKind } from './work-items'

/** The job that drains each kind, woken after a retry so the work starts now; pushes poll. */
const drains = { embed: 'embeddings:process', classify: 'ai:classify', mirror: 'mail:keywords' } as const
const topics = { embed: 'embeddings', classify: 'classification', mirror: 'tags', notify: 'queue' } as const

// Job registration imports the processors, so load it only when a producer wakes a drain.
export async function wakeWork(kind: keyof typeof drains) {
  const { queueAccountJob } = await import('./background-jobs')
  await queueAccountJob(drains[kind])
}

/** Starts one kind's failed items over and wakes the job that drains them. */
export async function retryFailedWork(kind: WorkKind) {
  return await transaction(async () => {
    const retried = await retryWork(kind)
    if (retried) {
      if (kind !== 'notify' && (kind !== 'mirror' || (await mailPreferences()).mirrorLabels)) {
        await wakeWork(kind)
      }
      await publishEvent(topics[kind], { state: 'queued', count: retried })
    }
    return retried
  })
}
