import { createHash } from 'node:crypto'
import { accountContext, withAccount } from './account-context'
import { currentAccount, listAccounts } from './accounts'
import { workDue } from './work-items'
import { db, safeError } from './db'
import { accountJobKey, defineJob, enqueue, isPending, lastFinished, RetryLater } from './job-queue'
import { syncMailServices, summarizeMailSync } from './mail'
import { inMailAccountScope, listMailAccounts } from './mail-accounts'
import { reservedTestHost } from './reserved-hosts'
import { syncDav } from './dav'
import { listGroupwareAccounts, syncDue } from './groupware-accounts'
import { groupwarePreferences } from './groupware-preferences'
import { processEmbeddings } from './embeddings'
import { embeddingIndex, embeddingSettings } from './embedding-config'
import { aiSettings, classifierRevision, processClassifications } from './ai'
import { processKeywords } from './mail-keywords'
import { mailPreferences } from './mail-preferences'
import { processOutbox } from './mail-outbox'
import { checkInlineAttachments, inlineCheckDue } from './inline-attachments'
import { arrivalClassificationsDue, queueArrivalClassification } from './mail-arrivals'
import { mailCardsDue, processMailCards } from './mail-cards'

/**
 * Every kind of per-account background work. The scheduler asks each `due` check once a minute and
 * queues what is due; workers run it. `drain` jobs queue themselves again while work remains.
 */
type AccountJob = {
  run: (payload: Record<string, unknown>) => Promise<unknown>
  due: () => Promise<boolean>
  drain?: boolean
  priority?: number
  timeoutMs?: number
}

/** Full IMAP reconciliation; live IDLE watchers pick up new mail between runs. */
export const MAIL_RECONCILE_MS = 5 * 60_000
const ready = async (sql: string, ...params: (string | number)[]) =>
  !!(await db()
    .prepare(`SELECT 1 AS found FROM ${sql} LIMIT 1`)
    .get(...params))

async function runMailSync(folders?: string[]) {
  const services = await syncMailServices(folders)
  const errors = services.flatMap(({ accountId, result }) =>
    'error' in result && result.error ? [`Mail service ${accountId}: ${result.error}`] : [],
  )
  if (errors.length) throw new Error(errors.join('; '))
  return summarizeMailSync(services)
}
const jobs = {
  'mail:sync': {
    run: async () => await runMailSync(),
    due: async () => {
      if (!(await listMailAccounts()).some(account => !reservedTestHost(account.host))) return false
      const last = await lastFinished(accountJobKey('mail:sync', accountId()))
      return !last || Date.now() - last >= MAIL_RECONCILE_MS
    },
    timeoutMs: 10 * 60_000,
  },
  // Runs whichever groupware accounts are due: requested, new, or past their interval.
  'dav:sync': {
    run: async () => {
      const result = await syncDav({ scheduled: true })
      const errors = result.accounts?.flatMap(account =>
        'errors' in account ? account.errors.map(error => `DAV service ${account.accountId}: ${error}`) : [],
      )
      if (errors?.length) throw new Error(errors.join('; '))
      return result
    },
    due: async () => {
      const minutes = (await groupwarePreferences()).syncIntervalMinutes
      return (await listGroupwareAccounts()).some(account => syncDue(account, minutes))
    },
    timeoutMs: 10 * 60_000,
  },
  'embeddings:process': {
    run: async () => await processEmbeddings(),
    due: async () => {
      const settings = await embeddingSettings()
      if (!settings.enabled) return false
      return await workDue('embed', (await embeddingIndex(settings)).key)
    },
    drain: true,
  },
  // Follow up promptly for waiting arrivals. Ordinary backlog keeps its scheduled pace.
  'ai:classify': {
    run: async () => {
      const result = await processClassifications()
      if (!('skipped' in result) && (await arrivalClassificationsDue())) await queueArrivalClassification()
      return result
    },
    due: async () => {
      if (!(await aiSettings()).enabled) return false
      return await workDue('classify', await classifierRevision())
    },
  },
  'mail:keywords': {
    run: async () => await processKeywords(),
    due: async () => (await mailPreferences()).mirrorLabels && (await workDue('mirror')),
    drain: true,
  },
  'mail:cards': {
    run: processMailCards,
    due: mailCardsDue,
    priority: -5,
  },
  'mail:outbox': {
    run: async () => await processOutbox(),
    due: async () =>
      await ready(
        "mail_drafts WHERE (state='queued' AND send_at<=?) OR state='sent-unfiled' OR (state='draft' AND revision>remote_revision AND updated_at<?)",
        Date.now(),
        Date.now() - 3000,
      ),
    priority: 10,
  },
  // Marks inline images of mail synced before the mark existed. Not drained: a folder that waits for
  // sync stays due, and one run a minute keeps that to one IMAP connection a minute.
  'mail:inline': {
    run: async () => await checkInlineAttachments(),
    due: inlineCheckDue,
    timeoutMs: 5 * 60_000,
  },
} satisfies Record<string, AccountJob>

export type AccountJobName = keyof typeof jobs
export const accountJobs: Record<AccountJobName, AccountJob> = jobs
const accountId = () => accountContext().accountId!

for (const [name, job] of Object.entries(accountJobs) as [AccountJobName, AccountJob][]) {
  defineJob(name, {
    timeoutMs: job.timeoutMs,
    run: async payload => {
      const result = await job.run(payload)
      if (job.drain && (await job.due())) await queueAccountJob(name)
      return result
    },
  })
}

/** Targeted sync of the folders a live IDLE watcher saw change. Waits if a full sync holds the mail lease. */
defineJob<{ folders: string[]; mailAccountId?: number }>('mail:folders', {
  maxAttempts: 5,
  run: async ({ folders, mailAccountId }) => {
    const result = await inMailAccountScope(mailAccountId, async () => await runMailSync(folders))
    if (result && typeof result === 'object' && 'skipped' in result && result.skipped) {
      throw new RetryLater(2_000)
    }
    return result
  },
})

/** Queues work for the current account (or `id`); a waiting copy absorbs repeats. */
export async function queueAccountJob(name: AccountJobName, options: { runAt?: number; id?: string } = {}) {
  const id = options.id || accountContext().accountId || (await currentAccount())?.id
  if (!id) throw new Error('An authenticated account is required')
  return await enqueue(name, {
    accountId: id,
    singletonKey: accountJobKey(name, id),
    runAt: options.runAt,
    priority: accountJobs[name].priority,
  })
}

export async function queueFolderSync(accountId: string, folders: string[], mailAccountId?: number) {
  const detail = createHash('sha256')
    .update(`${mailAccountId ?? ''}\n${folders.join('\n')}`)
    .digest('hex')
    .slice(0, 16)
  return await enqueue('mail:folders', {
    accountId,
    payload: { folders, mailAccountId },
    singletonKey: accountJobKey('mail:folders', accountId, detail),
    priority: 20,
  })
}

/**
 * The once-a-minute scheduler. It only decides what is due and queues it, so it stays cheap; the
 * work itself happens in queue workers. Account data sits behind row-level security, so the checks
 * run per account.
 */
export async function scheduleDueJobs() {
  const queued: { accountId: string; name: string }[] = []
  for (const account of await listAccounts()) {
    await withAccount(account.id, async () => {
      for (const [name, job] of Object.entries(accountJobs) as [AccountJobName, AccountJob][]) {
        try {
          if ((await isPending(accountJobKey(name, account.id))) || !(await job.due())) continue
          await queueAccountJob(name, { id: account.id })
          queued.push({ accountId: account.id, name })
        } catch (error) {
          console.error(`[schedule ${name}] ${safeError(error)}`)
        }
      }
    })
  }
  return { queued }
}
