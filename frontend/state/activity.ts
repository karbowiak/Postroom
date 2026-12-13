// Activity state: queue, background work, sync runs, AI usage and mail action history, with Sync
// now, Retry and Undo. Reads the workspace status (shared ['status'] key) for the tiles and the DAV
// services. GET /api/queue carries the jobs with their times and services; Recent runs pages
// through its `scope=sync` history.
import { signal } from 'nsh'
import type { Schemas } from '../api/client'
import { syncRuns } from '../data/activity'
import { waitForMailAction } from '../data/mailActions'
import type { QueueJob } from '../data/activity'
import { requestId } from './core'
import type { WorkspaceCore } from './core'
import type { QueryKey } from './query'
import { mailActionInvalidations } from './shared'
import { isStatus } from '../api/errors'
import { plural } from '../data/format'

export function createActivityState(core: WorkspaceCore) {
  const { api, queries, toasts } = core
  /** Activity's queries load while it is on screen; Settings → AI provider reads the usage too. */
  const onActivity = () => core.view() === 'activity'
  const on = (key: QueryKey, enabled: () => boolean = onActivity) => () => enabled() ? key : false
  const status = core.shared.status()
  /** The latest 50 jobs of every kind and the whole queue's counts: Background jobs. */
  const queue = queries.query(on(['activity', 'queue', 'all']), () => api.get('/api/queue'), { staleTime: 5_000 })
  /** The latest 50 mail and groupware syncs: Recent runs. */
  const syncQueue = queries.query(on(['activity', 'queue', 'sync']), () => api.get('/api/queue', { query: { scope: 'sync' } }), { staleTime: 5_000 })
  const work = queries.query(on(['activity', 'work']), () => api.get('/api/ai/work'), { staleTime: 15_000 })
  /** AI requests over the last 24 hours and 30 days, and the recent model groups. Settings → AI provider shares it. */
  const usage = queries.query(on(['activity', 'usage-summary'], () => onActivity() || core.view() === 'settings'), () => api.get('/api/ai/usage/summary'))
  // Needs review: the count of messages with AI suggestions waiting (the reference's classification.review), shared with Mail.
  const reviewCount = core.shared.reviewCount(onActivity)
  const review = { data: () => reviewCount.data() === undefined ? undefined : { total: reviewCount.data()! }, loading: reviewCount.loading, error: reviewCount.error }
  // Drafts in the Outbox (queued, sending, uncertain, sent but not filed). Under ['mail', 'drafts'] so draft writes refresh it.
  const outbox = queries.query(on(['mail', 'drafts', 'activity-outbox']), () => api.get('/api/mail-queue', { query: { queue: 'outbox', limit: 50 } }), { staleTime: 5_000 })
  const actions = queries.query(on(['activity', 'mail-actions']), () => api.get('/api/actions', { query: { limit: 50 } }), { staleTime: 0 })

  const services = () => status.data()?.groupware.services ?? []

  /**
   * Sync history loaded with Show older runs, and the cursor for the next page. It keeps the first
   * page's jobs it was loaded below, so a refresh that moves the first page up leaves no gap.
   */
  const older = signal<{ jobs: QueueJob[]; next: number | null } | null>(null)
  const loadingOlder = signal(false)
  /** The first sync page, then the older pages; the first page's copy of a job is the fresher. */
  const syncJobs = () => {
    const first = syncQueue.data()?.jobs ?? []
    const ids = new Set(first.map(job => job.id))
    return [...first, ...(older()?.jobs ?? []).filter(job => !ids.has(job.id))]
  }
  const olderCursor = () => older() ? older()!.next : syncQueue.data()?.nextBeforeId ?? null
  const hasOlderRuns = () => olderCursor() !== null
  async function loadOlderRuns() {
    const beforeId = olderCursor()
    if (beforeId === null || loadingOlder()) return
    loadingOlder.set(true)
    try {
      const page = await api.get('/api/queue', { query: { scope: 'sync', beforeId } })
      older.set({ jobs: [...syncJobs(), ...page.jobs], next: page.nextBeforeId ?? null })
    } catch {
      toasts.notify({ title: 'Could not load older runs', tone: 'error' })
    } finally {
      loadingOlder.set(false)
    }
  }

  const jobs = () => queue.data()?.jobs ?? []
  const runs = () => syncRuns(syncJobs())
  /** The DAV service refreshed most recently, for the Groupware tile. */
  const latestService = () => [...services()].sort((a, b) => (b.lastAttemptAt ?? 0) - (a.lastAttemptAt ?? 0))[0]

  const sync = queries.mutation(() => api.post('/api/sync', { body: { source: 'all' } }), {
    invalidates: () => [['activity'], ['status']],
  })
  async function syncNow() {
    try {
      await sync.run(undefined)
      toasts.notify({ title: 'Synchronization requested', tone: 'success' })
    } catch {
      toasts.notify({ title: 'Could not start synchronization', tone: 'error' })
    }
  }

  const retry = queries.mutation((kind: Schemas['AiKind']) => api.post('/api/ai/work/retry', { body: { kind } }), {
    invalidates: () => [['activity'], ['status']],
  })
  async function retryWork(kind: Schemas['AiKind']) {
    try {
      const { retried } = await retry.run(kind)
      toasts.notify({ title: `${plural(retried, kind === 'embed' ? 'chunk' : 'item')} queued again`, tone: 'success' })
    } catch {
      toasts.notify({ title: 'Could not retry this work.', tone: 'error' })
    }
  }

  // Failed AI tagging retries through POST /api/ai/work/retry with kind: 'classify'.
  const retryAi = queries.mutation(() => api.post('/api/ai/work/retry', { body: { kind: 'classify' } }), {
    invalidates: () => [['activity'], ['status']],
  })
  async function retryTagging() {
    try {
      const { retried } = await retryAi.run(undefined)
      toasts.notify({ title: retried ? `${plural(retried, 'message')} queued for AI tagging again` : 'Nothing could be retried', tone: retried ? 'success' : 'info' })
    } catch (error) {
      toasts.notify({ title: isStatus(error, 409) ? 'Turn on AI tagging in Settings to retry.' : 'Could not retry AI tagging.', tone: 'error' })
    }
  }

  const actionError = signal('')
  const undo = queries.mutation((id: string) => api.post('/api/actions/{id}/undo', { params: { id }, body: { requestId: requestId() } }), {
    invalidates: () => [...mailActionInvalidations],
  })
  async function undoAction(id: string) {
    actionError.set('')
    try {
      let result = await undo.run(id)
      if (result.state === 'running') {
        const latest = await waitForMailAction(() => api.get('/api/actions/{id}', { params: { id: result.id } }))
        if (!latest) {
          actionError.set('The undo continues on the server. Refresh in a moment.')
          return
        }
        result = latest
        void Promise.all(mailActionInvalidations.map(key => queries.invalidate(key)))
      }
      if (result.state !== 'done') actionError.set('Some messages could not be restored. Refresh the mail list.')
    } catch {
      actionError.set('Could not undo this action.')
    }
  }

  return {
    status, queue, syncQueue, work, usage, review, outbox, actions,
    jobs, runs, latestService,
    hasOlderRuns, loadingOlder, loadOlderRuns,
    syncing: sync.pending, syncNow,
    retrying: retry.pending, retryWork,
    retryingAi: retryAi.pending, retryTagging,
    undoing: undo.pending, actionError, undoAction,
  }
}

export type ActivityState = ReturnType<typeof createActivityState>
