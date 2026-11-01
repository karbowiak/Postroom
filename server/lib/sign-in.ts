import type { H3Event } from 'h3'
import { createSession } from './browser-sessions'
import { startAccountLive } from './live-mail'
import { queueAccountJob } from './background-jobs'
import type { Account } from './accounts'

/** Every way of signing in ends here: a session, live mail, and a catch-up pass of background work. */
export async function signedIn(event: H3Event, account: Account, remember: boolean) {
  await createSession(event, account, remember)
  await startAccountLive(account.id)
  for (const job of ['mail:sync', 'dav:sync', 'embeddings:process', 'ai:classify'] as const) {
    await queueAccountJob(job, { id: account.id })
  }
  return { email: account.email }
}
