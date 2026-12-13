// Activity helpers ported from the reference (app/utils/activity.ts, background-jobs.ts, time.ts),
// adapted to the contract: jobs carry River kinds and states, and mail syncs their recorded details.
import type { Schemas } from '../api/client'
import { formatCount, plural, relativeTime, toMillis } from './format'
import { toneColor } from './tones'

export { toneColor }

/** How many entries an activity list shows before it offers to expand. */
export const ACTIVITY_PREVIEW = 5
/** Background jobs shows a few more finished jobs before it offers to expand. */
export const JOBS_PREVIEW = 6


export function percent(part: number, whole: number) {
  return whole ? Math.min(100, Math.round((part / whole) * 1000) / 10) : 0
}

/**
 * Folds runs of consecutive items that share a key into one entry, so a dozen identical
 * "Mail · success" syncs read as one line with a count. Order is kept (newest first).
 */
export function collapse<T>(items: T[], key: (item: T) => string) {
  const groups: { key: string; item: T; items: T[] }[] = []
  for (const item of items) {
    const name = key(item)
    const last = groups.at(-1)
    if (last && last.key === name) last.items.push(item)
    else groups.push({ key: name, item, items: [item] })
  }
  return groups
}

const actionNames: Record<string, string> = {
  read: 'Marked read', unread: 'Marked unread', flag: 'Flagged', unflag: 'Unflagged', archive: 'Archived',
  trash: 'Moved to Trash', junk: 'Marked as junk', 'not-junk': 'Marked not junk', move: 'Moved',
}
export function actionLabel(kind: string, folder?: string | null) {
  if (kind === 'move' && folder) return `Moved to ${folder}`
  return actionNames[kind] || kind
}

/** A palette token per reference tone (re-exported from `data/tones.ts`). */

/** How each backend job kind reads, after the reference's jobLooks (keyed there by its own job names). */
export const jobLooks: Record<string, { label: string; tone: string }> = {
  sync_imap: { label: 'Mail reconciliation', tone: 'emerald' },
  sync_inbox: { label: 'Inbox sync', tone: 'emerald' },
  sync_dav: { label: 'Calendars & contacts', tone: 'sky' },
  search_embed: { label: 'Semantic indexing', tone: 'blue' },
  search_classify: { label: 'AI tagging', tone: 'amber' },
  mail_outbox: { label: 'Outbox', tone: 'emerald' },
  mail_outbox_followup: { label: 'Outbox follow-up', tone: 'emerald' },
  account_export: { label: 'Data export', tone: 'violet' },
}
export const jobLook = (kind: string) => jobLooks[kind] ?? { label: kind, tone: 'neutral' }

/** A job's place in Activity, from River's states. */
export type JobPhase = 'running' | 'retrying' | 'queued' | 'done' | 'failed' | 'cancelled'
export function jobPhase(job: Pick<Schemas['QueueJob'], 'state' | 'attempt'>): JobPhase {
  switch (job.state) {
    case 'running': return 'running'
    case 'retryable': return 'retrying'
    case 'available': case 'scheduled': case 'pending': return job.attempt > 0 ? 'retrying' : 'queued'
    case 'completed': return 'done'
    case 'cancelled': return 'cancelled'
    default: return 'failed'
  }
}
export const activePhase = (phase: JobPhase) => phase === 'running' || phase === 'retrying' || phase === 'queued'

export const phaseLabel: Record<JobPhase, string> = {
  running: 'Running', retrying: 'Retrying', queued: 'Queued', done: 'Done', failed: 'Failed', cancelled: 'Cancelled',
}
export const phaseTone: Record<JobPhase, string> = {
  running: 'sky', retrying: 'amber', queued: 'neutral', done: 'emerald', failed: 'rose', cancelled: 'neutral',
}

/** A job from GET /api/queue, with its queue times and the service a sync job refreshes. */
export type QueueJob = Schemas['QueueJob']

const ms = (value?: string | null) => (value ? Date.parse(value) : NaN)

export function jobDuration(value?: number | null) {
  if (value == null || Number.isNaN(value)) return ''
  if (value < 1000) return `${Math.max(1, Math.round(value))} ms`
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`
  return `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1000)}s`
}

/** The reference's jobRowDetail. */
export function jobDetail(job: QueueJob) {
  const phase = jobPhase(job)
  if (activePhase(phase)) {
    const attempt = phase === 'running' ? job.attempt : job.attempt + 1
    return attempt > 1 ? `Attempt ${attempt} of ${job.maxAttempts}` : ''
  }
  const parts = [jobDuration(ms(job.finalizedAt) - ms(job.attemptedAt))]
  if (job.attempt > 1) parts.push(`${job.attempt} attempts`)
  return parts.filter(Boolean).join(' · ')
}

/** "1 min ago", "in 27 s", "next": when a job started, runs next, or finished. Empty without times. */
export function jobWhen(job: QueueJob, now: number) {
  const phase = jobPhase(job)
  if (phase === 'running') return job.attemptedAt ? relativeTime(ms(job.attemptedAt), now) : ''
  if (phase === 'queued' || phase === 'retrying') {
    const at = ms(job.scheduledAt)
    return Number.isNaN(at) ? '' : at <= now ? 'next' : relativeTime(at, now)
  }
  const at = ms(job.finalizedAt ?? job.attemptedAt)
  return Number.isNaN(at) ? '' : relativeTime(at, now)
}

/** A sync run for Recent runs: a mail sync or a DAV service's refresh from the queue. */
export interface SyncRun {
  id: number
  source: string
  phase: JobPhase
  attempt: number
  maxAttempts: number
  /** When it started (ms), or when it was created if it has not started. */
  at?: number
  /** Messages the latest attempt imported, when the mail sync recorded it. */
  processed?: number
  /** What started it and how far it got, from the mail sync's details. */
  detail?: string
  /** A recorded outcome that River's state does not tell (skipped or deferred). */
  outcome?: 'skipped' | 'deferred'
}

const triggerLabels: Record<Schemas['ImapSyncTrigger'], string> = {
  scheduled: 'Scheduled', requested: 'Requested', idle: 'New mail', watch_start: 'Watch started',
}

/** A mail sync's recorded trigger, outcome and counts; anything not recorded is left out. */
export function imapSyncDetail(sync: Schemas['ImapSyncRun'] | null | undefined): Pick<SyncRun, 'processed' | 'detail' | 'outcome'> {
  if (!sync) return {}
  const attempt = sync.latestAttempt ?? null
  const folders = attempt?.foldersSynced != null && attempt.foldersDiscovered != null
    ? `${formatCount(attempt.foldersSynced)} of ${formatCount(attempt.foldersDiscovered)} folders`
    : attempt?.foldersSynced != null ? plural(attempt.foldersSynced, 'folder') : ''
  const outcome = attempt?.outcome === 'skipped' || attempt?.outcome === 'deferred' ? attempt.outcome : undefined
  return {
    processed: attempt?.messagesImported ?? undefined,
    detail: [sync.trigger ? triggerLabels[sync.trigger] : '', folders].filter(Boolean).join(' · ') || undefined,
    outcome,
  }
}

/**
 * Mail syncs and DAV refreshes from the queue, newest (highest job id) first. A DAV refresh is named
 * by its service. Queued and cancelled runs are left out: Background jobs lists them.
 */
export function syncRuns(jobs: QueueJob[]): SyncRun[] {
  const runs: SyncRun[] = []
  for (const job of jobs) {
    if (job.kind !== 'sync_imap' && job.kind !== 'sync_inbox' && job.kind !== 'sync_dav') continue
    const phase = jobPhase(job)
    if (phase === 'queued' || phase === 'cancelled') continue
    const at = ms(job.attemptedAt ?? job.createdAt)
    runs.push({
      id: job.id, source: job.kind === 'sync_dav' ? job.service?.label || 'Groupware' : 'Mail', phase, attempt: job.attempt, maxAttempts: job.maxAttempts,
      at: Number.isNaN(at) ? undefined : at, ...imapSyncDetail(job.imapSync),
    })
  }
  return runs.sort((a, b) => b.id - a.id)
}

/** The status a run shows: a recorded skip or deferral, else River's phase. */
export function runStatus(run: SyncRun) {
  if (run.outcome === 'skipped') return { label: 'Skipped', tone: 'neutral' }
  if (run.outcome === 'deferred') return { label: 'Deferred', tone: 'amber' }
  return null
}

/** "×3 · 42 processed · Scheduled · 12 of 14 folders": processed sums the runs that recorded it. */
export function runDetail(runs: SyncRun[]) {
  const first = runs[0]!
  const counted = runs.filter(run => run.processed !== undefined)
  return [
    runs.length > 1 ? `×${runs.length}` : '',
    counted.length ? `${formatCount(counted.reduce((sum, run) => sum + run.processed!, 0))} processed` : '',
    first.detail ?? '',
    first.attempt > 1 ? `Attempt ${first.attempt} of ${first.maxAttempts}` : '',
  ].filter(Boolean).join(' · ')
}

export const runLabel: Partial<Record<JobPhase, string>> = { running: 'Running', retrying: 'Retrying', done: 'Success', failed: 'Failed' }

/** The UI's names for the contract's queue counts: "7 done · 1 failed". */
export function queueTotals(counts: Schemas['StateCount'][]) {
  const of = (...states: string[]) => counts.filter(row => states.includes(row.state)).reduce((sum, row) => sum + row.count, 0)
  return { done: of('completed'), failed: of('discarded') }
}

export function workPending(item: Schemas['WorkSummary']) {
  return item.queued + item.running + item.retrying
}

/** Each background work kind as Activity names it. */
export const workLabels: Record<Schemas['Kind'], string> = {
  embed: 'Semantic index',
  classify: 'AI tagging',
  keyword: 'Tag mirroring',
  mirror: 'Draft mirroring',
  notify: 'Push notifications',
  highlight: 'Inbox highlights',
}

/** The counts line from the flat WorkSummary counters. */
export function workCounts(item: Schemas['WorkSummary']) {
  return [
    item.queued && `${formatCount(item.queued)} waiting`,
    item.running && `${formatCount(item.running)} running`,
    item.retrying && `${formatCount(item.retrying)} retrying`,
    item.failed && `${formatCount(item.failed)} failed`,
    item.uncertain && `${formatCount(item.uncertain)} uncertain`,
  ].filter(Boolean).join(' · ')
}

export function workWhen(item: Schemas['WorkSummary'], now: number, paused = false) {
  if (paused && item.kind === 'embed' && workPending(item)) return 'Paused in Settings → Semantic search'
  if (item.running) return 'Working now'
  if (!workPending(item)) return 'Idle'
  const nextAtMs = toMillis(item.nextAt)
  if (nextAtMs && nextAtMs > now) return `Next try ${relativeTime(item.nextAt, now)}`
  return `Oldest added ${relativeTime(item.oldestAt, now)}`
}

export function problemSubject(problem: Schemas['WorkProblem']) {
  return `Item #${problem.id}`
}

/** The reference's money(): provider-reported cost, or a dash when no request reported one. */
export function money(value: number | null | undefined) {
  if (value == null) return '—'
  if (value === 0) return '$0'
  return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(value < 1 ? 4 : 2)}`
}

/** The Activity tile's money(), rounder than Settings: "$0.0042", "$1.84", "$24". Null is not reported. */
export function spend(value: number | null | undefined) {
  if (value == null) return '—'
  if (value === 0) return '$0'
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(value < 10 ? 2 : 0)}`
}

/** Input plus output tokens, or null when neither was reported. */
export function tokenTotal(row: { inputTokens?: number | null; outputTokens?: number | null }) {
  return row.inputTokens == null && row.outputTokens == null ? null : (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
}

/** Whether any recent model group ran on a remote provider (Ollama is local; an unknown provider is not counted). */
export function usesRemoteAi(summary: Schemas['UsageWindows']) {
  return summary.models.some(row => !!row.provider && row.provider !== 'ollama')
}

export function compact(value: number) {
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k` : String(value)
}
