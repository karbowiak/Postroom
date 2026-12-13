// Activity fixtures: synthetic data in the contract's shapes and the routes that serve it. The
// queue holds the user's jobs (River kinds and states, as the backend's sync_runs list them),
// outstanding background work and AI usage.
import type { Schemas } from '../api/client'
import { flattenAccounts } from '../data/accounts'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'

const hour = 3_600_000
const sec = (ms: number) => Math.floor(ms / 1000)

export type FixtureJob = Schemas['RecentJob'] & { service?: number }

const syncKinds = new Set(['sync_imap', 'sync_inbox', 'sync_dav'])
const waiting = new Set(['available', 'scheduled', 'pending'])
const iso = (at: number) => new Date(at).toISOString()

function imap(job: FixtureJob, trigger: Schemas['ImapSyncTrigger'] | null, outcome: Schemas['ImapSyncOutcome'] | null, counts: { discovered?: number; synced?: number; imported?: number; remote?: number } = {}): FixtureJob {
  const started = job.attemptedAt ?? job.createdAt ?? new Date(0).toISOString()
  job.imapSync = {
    serviceId: 1, trigger,
    latestAttempt: {
      number: Math.max(1, job.attempt), startedAt: started, finishedAt: job.finalizedAt ?? null, outcome,
      foldersDiscovered: counts.discovered ?? null, foldersSynced: counts.synced ?? null,
      messagesImported: counts.imported ?? null, messagesRemote: counts.remote ?? null,
    },
  }
  return job
}

function job(now: number, id: number, kind: string, state: string, ago: number, took = 0, attempt = 1, service?: number): FixtureJob {
  const created = now - Math.max(ago, 0)
  const started = state === 'available' || state === 'scheduled' || state === 'pending' || state === 'cancelled' ? null : created + 200
  const finished = ['completed', 'discarded', 'cancelled'].includes(state) ? (started ?? created) + took : null
  return {
    id, kind, state, attempt, maxAttempts: 3, service,
    createdAt: iso(created), scheduledAt: iso(ago < 0 ? now - ago : state === 'retryable' ? now + 27_000 : created), attemptedAt: started === null ? null : iso(started),
    finalizedAt: finished === null ? null : iso(finished),
  }
}

export function seedActivity(now: number) {
  const m = 60_000
  const jobs: FixtureJob[] = [
    job(now, 1048, 'search_embed', 'running', 1 * m),
    imap(job(now, 1047, 'sync_imap', 'retryable', 4 * m, 0, 2), 'requested', 'failed', { discovered: 14, synced: 9 }),
    job(now, 1046, 'sync_dav', 'scheduled', -22 * m, 0, 0, 11),
    job(now, 1045, 'mail_outbox', 'completed', 6_000, 26),
    imap(job(now, 1044, 'sync_imap', 'completed', 3 * m + 4_200, 4_200), 'idle', 'succeeded', { discovered: 14, synced: 14, imported: 6, remote: 18_412 }),
    job(now, 1043, 'sync_dav', 'completed', 10 * m + 2_900, 2_900, 1, 11),
    job(now, 1042, 'search_classify', 'completed', 12 * m + 7_600, 7_600),
    job(now, 1041, 'mail_outbox_followup', 'completed', 18 * m, 380),
    imap(job(now, 1040, 'sync_imap', 'discarded', 35 * m + 1_100, 1_100, 3), 'scheduled', 'failed', { discovered: 14, synced: 3, imported: 0 }),
    job(now, 1039, 'sync_dav', 'completed', 48 * m, 3_400, 2, 13),
    imap(job(now, 1038, 'sync_imap', 'completed', 75 * m, 2_100), 'scheduled', 'skipped'),
    imap(job(now, 1037, 'sync_imap', 'completed', 105 * m, 1_900), 'scheduled', 'succeeded', { discovered: 14, synced: 14, imported: 23, remote: 18_406 }),
    job(now, 1036, 'sync_dav', 'completed', 128 * m, 2_600, 1, 12),
    job(now, 1035, 'sync_imap', 'completed', 152 * m, 2_400),
    job(now, 1034, 'search_embed', 'completed', 170 * m, 12_300),
    job(now, 1033, 'sync_inbox', 'cancelled', 260 * m),
    ...Array.from({ length: 48 }, (_, i) => {
      const id = 1032 - i
      const ago = 270 * m + i * 15 * m
      return i % 2
        ? job(now, id, 'sync_dav', 'completed', ago, 2_200 + (i % 5) * 300, 1, 11 + ((i >> 1) % 3))
        : imap(job(now, id, 'sync_imap', 'completed', ago, 1_800 + (i % 7) * 200), 'scheduled', 'succeeded', { discovered: 14, synced: 14, imported: (i * 7) % 5, remote: 18_400 - i })
    }),
  ]
  const work: Schemas['WorkSummary'][] = [{
    kind: 'embed',
    queued: 0,
    running: 0,
    retrying: 0,
    failed: 2,
    uncertain: 0,
    nextAt: null,
    oldestAt: null,
    problems: [
      { id: 9021, state: 'failed', attempts: 3, retryAt: null, updatedAt: sec(now - 2 * hour), error: 'Embedding provider answered HTTP 429' },
      { id: 9017, state: 'failed', attempts: 3, retryAt: null, updatedAt: sec(now - 5 * hour), error: 'Request timed out after 30 s' },
    ],
  }, {
    kind: 'classify',
    queued: 3,
    running: 1,
    retrying: 0,
    failed: 2,
    uncertain: 0,
    nextAt: null,
    oldestAt: sec(now - 4 * 60_000),
    problems: [
      { id: 7713, state: 'failed', attempts: 3, retryAt: null, updatedAt: sec(now - 3 * hour), error: 'The model answered without valid tags' },
      { id: 7709, state: 'failed', attempts: 3, retryAt: null, updatedAt: sec(now - 6 * hour), error: 'AI provider answered HTTP 503' },
    ],
  }, {
    kind: 'keyword',
    queued: 0,
    running: 0,
    retrying: 1,
    failed: 0,
    uncertain: 0,
    nextAt: sec(now + 27_000),
    oldestAt: sec(now - 3 * 60_000),
    problems: [],
  }, {
    kind: 'notify',
    queued: 0,
    running: 0,
    retrying: 0,
    failed: 0,
    uncertain: 0,
    nextAt: null,
    oldestAt: null,
    problems: [],
  }]
  const usage: Schemas['UsageSummary'][] = [
    { purpose: 'classify', model: 'gpt-4.1-mini', provider: 'openai', requests: 4, errors: 1, durationMs: 5_240, items: 12, inputTokens: 3_412, outputTokens: 418 },
    { purpose: 'search', model: 'text-embedding-3-small', provider: 'openai', requests: 2, errors: 0, durationMs: 640, items: 2, inputTokens: 38, outputTokens: null },
  ]
  const models: Schemas['UsageWindowModel'][] = [
    { provider: 'openai', model: 'gpt-4.1-mini', purpose: 'classify', requests: 46, failed: 2, items: 138, durationMs: 61_400, inputTokens: 41_236, outputTokens: 5_118, cost: 0.0412, lastAt: now - 2 * hour },
    { provider: 'ollama', model: 'nomic-embed-text', purpose: 'embed', requests: 214, failed: 0, items: 3_420, durationMs: 182_000, inputTokens: null, outputTokens: null, cost: null, lastAt: now - 3 * hour },
    { provider: 'openai', model: 'text-embedding-3-small', purpose: 'search', requests: 18, failed: 0, items: 18, durationMs: 5_760, inputTokens: 342, outputTokens: null, cost: null, lastAt: now - 5 * hour },
    { provider: 'openai', model: 'gpt-4.1-mini', purpose: 'test', requests: 2, failed: 1, items: 2, durationMs: 2_100, inputTokens: 1_204, outputTokens: 88, cost: 0.0011, lastAt: now - 9 * 24 * hour },
  ]
  const summary: Schemas['UsageWindows'] = {
    day: { requests: 31, failed: 1, items: 412, durationMs: 23_800, inputTokens: 6_120, outputTokens: 744, cost: 0.0061 },
    month: { requests: 280, failed: 3, items: 3_578, durationMs: 251_260, inputTokens: 42_782, outputTokens: 5_206, cost: 0.0423 },
    models,
  }
  return { jobs, work, usage, summary, nextJob: 1049, classifyQueued: 0 }
}

export function activityRoutes(store: FixtureStore): Routes {
  const activity = store.activity

  function enqueue(kind: string, service?: number) {
    const shared = activity.jobs.find(row => row.kind === kind && waiting.has(row.state) && (service === undefined || row.service === undefined || row.service === service))
    if (shared) return shared.id
    const id = activity.nextJob++
    activity.jobs.unshift(job(store.now, id, kind, 'available', 0, 0, 0, service))
    return id
  }

  function counts(): Schemas['StateCount'][] {
    const byState = new Map<string, number>()
    for (const row of activity.jobs) byState.set(row.state, (byState.get(row.state) ?? 0) + 1)
    return [...byState].map(([state, count]) => ({ state, count }))
  }

  function serviceOf(row: FixtureJob): Schemas['QueueService'] | null {
    if (row.service !== undefined) {
      const dav = flattenAccounts(store.settings.davAccounts).find(a => a.id === row.service && (a.type === 'caldav' || a.type === 'carddav'))
      return dav ? { id: dav.id, kind: dav.type as 'caldav' | 'carddav', label: dav.label } : null
    }
    const imapId = row.imapSync?.serviceId
    const account = imapId === undefined ? undefined : store.mail.accounts.find(a => a.id === imapId)
    return account ? { id: account.id, kind: 'imap', label: account.label } : null
  }

  const queueJob = (row: FixtureJob): Schemas['QueueJob'] => {
    const { service: _service, ...job } = row
    return { ...job, service: serviceOf(row) }
  }

  return {
    'GET /api/queue': ({ query }) => {
      const limit = query.limit === undefined ? 50 : Number(query.limit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new FixtureError(400, 'limit must be between 1 and 50')
      const scope = query.scope ?? 'all'
      if (scope !== 'all' && scope !== 'sync') throw new FixtureError(400, 'scope must be all or sync')
      const before = query.beforeId === undefined ? Infinity : Number(query.beforeId)
      const rows = activity.jobs.filter(row => row.id < before && (scope === 'all' || syncKinds.has(row.kind))).sort((a, b) => b.id - a.id)
      const page = rows.slice(0, limit)
      return { counts: counts(), jobs: page.map(queueJob), nextBeforeId: rows.length > limit ? page.at(-1)!.id : null }
    },
    'GET /api/ai/work': () => activity.work,
    'POST /api/ai/work/retry': ({ body }) => {
      const kind = body.kind
      if (kind === 'classify' && !store.settings.classifier.enabled) throw new FixtureError(409, 'Turn on AI tagging first.')
      let retried = 0
      for (const item of activity.work.filter(row => row.kind === kind)) {
        if (body.id != null) {
          const match = item.problems.find(p => p.id === body.id && p.state === 'failed')
          if (!match) continue
          retried += 1
          item.queued += 1
          item.failed = Math.max(0, item.failed - 1)
          item.problems = item.problems.filter(p => p.id !== body.id)
        } else {
          retried += item.failed
          item.queued += item.failed
          item.failed = 0
          item.problems = item.problems.filter(p => p.state !== 'failed')
        }
        if (item.queued) item.oldestAt ??= sec(store.now)
      }
      if (retried) enqueue(kind === 'classify' ? 'search_classify' : 'search_embed')
      return { retried }
    },
    'POST /api/sync': ({ body }) => {
      const source = body.source ?? 'all'
      const jobIds: number[] = []
      if (source === 'all' || source === 'mail') jobIds.push(enqueue('sync_imap'))
      if (source === 'all' || source === 'groupware') jobIds.push(enqueue('sync_dav'))
      const embeddingsQueued = source === 'all' || source === 'embeddings'
      if (embeddingsQueued) jobIds.push(enqueue('search_embed'))
      return { source, jobIds: [...new Set(jobIds)], embeddingsQueued }
    },
    'POST /api/ai/tagging/queue': ({ body }) => {
      const asked = 'messageIds' in body ? body.messageIds.length : Math.max(0, body.recent)
      const queued = Math.min(asked, store.mail.messages.length)
      activity.classifyQueued += queued
      if (queued) enqueue('search_classify')
      return { queued, skipped: asked - queued }
    },
    'GET /api/ai/sender-memory': () => ({
      senders: [
        { address: 'billing@utilities.example', tag: 'Receipts', tagId: 3, color: 'emerald', yes: 6, no: 0, rule: 'apply' },
        { address: 'news@weekly.example.test', tag: 'Newsletters', tagId: 5, color: 'sky', yes: 4, no: 1, rule: 'apply' },
      ],
    }),
    'GET /api/ai/usage': () => activity.usage,
    'GET /api/ai/usage/summary': () => activity.summary,
  }
}

export function recentJobs(store: FixtureStore): Schemas['RecentJob'][] {
  return store.activity.jobs.slice(0, 30).map(({ service: _service, ...row }) => row)
}
