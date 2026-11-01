import type { AccountQueue, QueueJobRow } from '../../server/lib/job-queue'

export type { AccountQueue, QueueJobRow }

/** How each background job reads in the UI, and when the scheduler runs it. */
export const jobLooks: Record<string, { label: string; icon: string; tone: string; when: string }> = {
  'mail:sync': {
    label: 'Mail reconciliation',
    icon: 'i-lucide-mail',
    tone: 'emerald',
    when: 'Every 5 minutes, on sign-in and on Sync now',
  },
  'mail:folders': {
    label: 'Folder updates',
    icon: 'i-lucide-folder-sync',
    tone: 'emerald',
    when: 'When live IMAP push sees a folder change',
  },
  'dav:sync': {
    label: 'Calendars & contacts',
    icon: 'i-lucide-calendar-days',
    tone: 'sky',
    when: 'At your groupware sync interval',
  },
  'embeddings:process': {
    label: 'Semantic indexing',
    icon: 'i-lucide-brain-circuit',
    tone: 'blue',
    when: 'While messages wait for vectors',
  },
  'ai:classify': {
    label: 'AI tagging',
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    when: 'Once a minute while mail waits to be tagged',
  },
  'mail:keywords': {
    label: 'Label mirroring',
    icon: 'i-lucide-tags',
    tone: 'violet',
    when: 'While tag changes wait to reach your mail server',
  },
  'mail:outbox': {
    label: 'Outbox',
    icon: 'i-lucide-send',
    tone: 'emerald',
    when: 'At each message’s send time',
  },
}
export const jobLook = (name: string) =>
  jobLooks[name] || { label: name, icon: 'i-lucide-cog', tone: 'neutral', when: '' }

export function jobDuration(ms?: number | null) {
  if (ms == null) return '—'
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

/** "in 40 s", "2 min ago": short relative times for queue rows. */
export function relativeTime(at: number | null | undefined, now = Date.now()) {
  if (!at) return '—'
  const diff = at - now
  const abs = Math.abs(diff)
  const text =
    abs < 45_000
      ? `${Math.max(1, Math.round(abs / 1000))} s`
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)} min`
        : abs < 86_400_000
          ? `${Math.round(abs / 3_600_000)} h`
          : `${Math.round(abs / 86_400_000)} d`
  return diff > 0 ? `in ${text}` : `${text} ago`
}

export function jobRowDetail(row: QueueJobRow) {
  // The state badge already says running or queued; only a retry adds anything.
  if (row.state === 'running' || row.state === 'queued') {
    const attempt = row.state === 'running' ? row.attempts : row.attempts + 1
    return attempt > 1 ? `Attempt ${attempt} of ${row.maxAttempts}` : ''
  }
  const parts = [jobDuration(row.finishedAt && row.startedAt ? row.finishedAt - row.startedAt : null)]
  if (row.processed) parts.push(`${row.processed.toLocaleString('en-GB')} processed`)
  if (row.attempts > 1) parts.push(`${row.attempts} attempts`)
  return parts.join(' · ')
}
