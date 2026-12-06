import { db } from './db'
import { currentAccount } from './accounts'
import { accountJobKey, enqueue } from './job-queue'
import { listMailAccounts } from './mail-accounts'

/** Queues the outbox for the next send time or pending draft upload; the job queue runs it on time. */
export async function wakeOutbox() {
  const accountId = (await currentAccount())!.id
  if (!(await listMailAccounts()).length) return
  const next = (await db()
    .prepare(
      "SELECT min(at) AS at FROM (SELECT send_at AS at FROM mail_drafts WHERE state='queued' UNION ALL SELECT updated_at+3000 FROM mail_drafts WHERE state='draft' AND revision>remote_revision AND error IS NULL)",
    )
    .get()) as {
    at: number | null
  }
  if (next.at === null) return
  await enqueue('mail:outbox', {
    accountId,
    singletonKey: accountJobKey('mail:outbox', accountId),
    runAt: Math.max(Date.now() + 250, next.at),
    priority: 10,
  })
}
