import { z } from 'zod'
import { queueAccountJob, type AccountJobName } from '../lib/background-jobs'
import { requestGroupwareSync } from '../lib/groupware-accounts'
export default defineEventHandler(async event => {
  const { source } = validateInput(
    z.object({ source: z.enum(['all', 'mail', 'groupware', 'nextcloud', 'embeddings']).default('all') }),
    (await readBody(event)) || {},
  )
  const jobs: AccountJobName[] =
    source === 'all'
      ? ['mail:sync', 'dav:sync', 'embeddings:process']
      : [source === 'mail' ? 'mail:sync' : source === 'embeddings' ? 'embeddings:process' : 'dav:sync']
  // An explicit sync covers every groupware account, whatever its interval.
  if (jobs.includes('dav:sync')) await requestGroupwareSync()
  for (const job of jobs) await queueAccountJob(job)
  setResponseStatus(event, 202)
  return { accepted: jobs }
})
