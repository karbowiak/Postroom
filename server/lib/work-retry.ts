import { queueAccountJob } from './background-jobs'
import { keywordStatus, wakeKeywordJob } from './mail-keywords'
import { mailPreferences } from './mail-preferences'
import { transaction } from './db'
import { publishEvent } from './events'
import { retryWork, type WorkKind } from './work-items'

/** The job that drains each kind, woken after a retry so the work starts now; pushes poll. */
const drains = { embed: 'embeddings:process', classify: 'ai:classify', card: 'mail:cards' } as const
const topics = {
  embed: 'embeddings',
  classify: 'classification',
  mirror: 'tags',
  notify: 'queue',
  card: 'queue',
} as const

/** Starts one kind's failed items over and wakes the job that drains them. */
export async function retryFailedWork(kind: WorkKind) {
  return await transaction(async () => {
    const retried = await retryWork(kind)
    if (retried) {
      if (kind === 'mirror') {
        if ((await mailPreferences()).mirrorLabels) await wakeKeywordJob()
      } else if (kind !== 'notify') {
        await queueAccountJob(drains[kind])
      }
      await publishEvent(topics[kind], { state: 'queued', count: retried })
    }
    return retried
  })
}

export async function retryKeywords() {
  await retryFailedWork('mirror')
  return await keywordStatus()
}
