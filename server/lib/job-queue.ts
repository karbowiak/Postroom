import { randomUUID } from 'node:crypto'
import { withAccount } from './account-context'
import { postgres, registryDatabase } from './postgres'
import { safeError } from './db'
import { publishEvent } from './events'

/**
 * A small durable job queue on PostgreSQL. Producers `enqueue`; workers claim with
 * `FOR UPDATE SKIP LOCKED`, so any number of processes can share it. A singleton key allows one
 * waiting and one running copy at a time, which is what "sync this account" needs: a request that
 * arrives mid-run is kept for afterwards instead of overlapping or being dropped.
 */

export type JobDefinition<P = Record<string, unknown>> = {
  run: (payload: P) => Promise<unknown>
  /** Lease length; a job that stops heartbeating (crashed process) is retried once it expires. */
  timeoutMs?: number
  maxAttempts?: number
  /** Delay before retry `attempt` (1-based); defaults to 15s doubling up to an hour. */
  backoffMs?: (attempt: number) => number
}

/** Thrown by a job that could not start yet (a lease is held elsewhere). Retries without costing an attempt. */
export class RetryLater extends Error {
  constructor(readonly delayMs: number) {
    super('Retry later')
  }
}

export type EnqueueOptions = {
  accountId?: string | null
  payload?: Record<string, unknown>
  singletonKey?: string
  /** Epoch milliseconds. A waiting singleton keeps whichever run time is sooner. */
  runAt?: number
  priority?: number
  maxAttempts?: number
}

export type QueuedJob = {
  id: number
  name: string
  account_id: string | null
  payload: string
  attempts: number
  max_attempts: number
  locked_by: string
}

const channel = 'postroom_queue'
/** Tells the account's open tabs that its queue changed; Activity and System refresh from it. */
async function announce(accountId: string | null, name: string, state: string) {
  if (!accountId) return
  await withAccount(accountId, async () => await publishEvent('queue', { name, state })).catch(error =>
    console.error('[queue event]', safeError(error)),
  )
}
const definitions = new Map<string, JobDefinition>()
const q = () => registryDatabase

/** The singleton key for one kind of per-account work, e.g. "mail:sync:<account>". */
export function accountJobKey(name: string, accountId: string, detail?: string) {
  return detail ? `${name}:${accountId}:${detail}` : `${name}:${accountId}`
}

export function defineJob<P extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
  definition: JobDefinition<P>,
) {
  // Payloads round-trip through JSON; the producer and the definition agree on their shape.
  definitions.set(name, { ...definition, run: payload => definition.run(payload as P) })
}
export function jobDefinition(name: string) {
  return definitions.get(name)
}

export async function enqueue(name: string, options: EnqueueOptions = {}) {
  const now = Date.now()
  const result = await q()
    .prepare(
      `INSERT INTO queue.jobs(name,account_id,singleton_key,payload,priority,max_attempts,run_at,created_at)
    VALUES(?,?,?,?::jsonb,?,?,?,?)
    ON CONFLICT(singleton_key) WHERE state='queued' AND singleton_key IS NOT NULL
    DO UPDATE SET run_at=LEAST(queue.jobs.run_at,excluded.run_at),priority=GREATEST(queue.jobs.priority,excluded.priority)
    RETURNING id`,
    )
    .get<{ id: number }>(
      name,
      options.accountId ?? null,
      options.singletonKey ?? null,
      JSON.stringify(options.payload || {}),
      options.priority ?? 0,
      options.maxAttempts ?? definitions.get(name)?.maxAttempts ?? 3,
      options.runAt ?? now,
      now,
    )
  wake()
  await announce(options.accountId ?? null, name, 'queued')
  return result?.id ?? null
}

/**
 * Claims up to `limit` ready jobs. A job waits while another copy with its singleton key runs, and an
 * account never holds more than `perAccount` running jobs, so one large import cannot starve others.
 */
export async function claimJobs(
  limit: number,
  worker: string,
  names = [...definitions.keys()],
  perAccount = 2,
) {
  if (limit < 1 || !names.length) return []
  const now = Date.now()
  const rows = await q()
    .prepare(
      `WITH candidates AS (
      SELECT c.id,c.account_id,c.priority,c.run_at FROM queue.jobs c
      WHERE c.state='queued' AND c.run_at<=? AND c.name = ANY(string_to_array(?, ','))
        AND (c.singleton_key IS NULL OR NOT EXISTS(
          SELECT 1 FROM queue.jobs r WHERE r.state='running' AND r.singleton_key=c.singleton_key))
      ORDER BY c.priority DESC,c.run_at,c.id
      LIMIT ? FOR UPDATE SKIP LOCKED
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY account_id ORDER BY priority DESC,run_at,id) AS n FROM candidates
    ), busy AS (
      SELECT account_id,count(*) AS n FROM queue.jobs WHERE state='running' GROUP BY account_id
    ), chosen AS (
      SELECT r.id FROM ranked r LEFT JOIN busy b ON b.account_id=r.account_id
      WHERE r.account_id IS NULL OR r.n+coalesce(b.n,0)<=?
      ORDER BY r.priority DESC,r.run_at,r.id LIMIT ?
    )
    UPDATE queue.jobs j SET state='running',attempts=j.attempts+1,started_at=?,locked_until=?,locked_by=?
    FROM chosen WHERE j.id=chosen.id
    RETURNING j.id,j.name,j.account_id,j.payload,j.attempts,j.max_attempts,j.locked_by`,
    )
    .all<QueuedJob>(now, names.join(','), limit * 4, perAccount, limit, now, now + leaseMs(), worker)
  return rows.map(row => ({ ...row, account_id: row.account_id ? String(row.account_id) : null }))
}

const leaseMs = (name?: string) => (name && definitions.get(name)?.timeoutMs) || 5 * 60_000

async function heartbeat(job: QueuedJob) {
  await q()
    .prepare("UPDATE queue.jobs SET locked_until=? WHERE id=? AND state='running' AND locked_by=?")
    .run(Date.now() + leaseMs(job.name), job.id, job.locked_by)
}

async function finish(job: QueuedJob, outcome: { result?: unknown; error?: unknown }) {
  const now = Date.now()
  const definition = definitions.get(job.name)
  if (outcome.error instanceof RetryLater) {
    const runAt = now + outcome.error.delayMs
    await q()
      .prepare(
        "UPDATE queue.jobs SET state='queued',attempts=attempts-1,run_at=?,locked_until=NULL,locked_by=NULL WHERE id=? AND locked_by=?",
      )
      .run(runAt, job.id, job.locked_by)
      .catch(async () => await settleConflict(job, runAt))
    return
  }
  if (outcome.error !== undefined) {
    const retry = job.attempts < job.max_attempts
    const delay = (definition?.backoffMs || defaultBackoff)(job.attempts)
    await q()
      .prepare(
        `UPDATE queue.jobs SET state=?,error=?,run_at=?,finished_at=?,locked_until=NULL,locked_by=NULL
      WHERE id=? AND locked_by=?`,
      )
      .run(
        retry ? 'queued' : 'failed',
        safeError(outcome.error),
        now + delay,
        retry ? null : now,
        job.id,
        job.locked_by,
      )
      .catch(async () => await settleConflict(job, now + delay))
    return
  }
  await q()
    .prepare(
      "UPDATE queue.jobs SET state='done',result=?::jsonb,error=NULL,finished_at=?,locked_until=NULL,locked_by=NULL WHERE id=? AND locked_by=?",
    )
    .run(compactResult(outcome.result), now, job.id, job.locked_by)
}

/**
 * Re-queueing can collide with a newer waiting copy of the same singleton. The newer copy already
 * covers the work, so this one is folded into it.
 */
async function settleConflict(job: QueuedJob, runAt: number) {
  await q()
    .prepare(
      `UPDATE queue.jobs w SET run_at=LEAST(w.run_at,?) FROM queue.jobs j
    WHERE j.id=? AND w.state='queued' AND w.singleton_key=j.singleton_key`,
    )
    .run(runAt, job.id)
  await q()
    .prepare(
      "UPDATE queue.jobs SET state='cancelled',error='Merged into a newer queued run',finished_at=?,locked_until=NULL,locked_by=NULL WHERE id=? AND locked_by=?",
    )
    .run(Date.now(), job.id, job.locked_by)
}

const defaultBackoff = (attempt: number) => Math.min(3_600_000, 15_000 * 2 ** (attempt - 1))

/** Results are for the Activity page and debugging; keep them small. */
function compactResult(result: unknown) {
  if (result === undefined) return null
  try {
    const text = JSON.stringify(result)
    return text.length > 4000 ? JSON.stringify({ truncated: true }) : text
  } catch {
    return null
  }
}

/** Runs one claimed job in its account's context, keeping its lease alive until it settles. */
export async function runJob(job: QueuedJob) {
  const definition = definitions.get(job.name)
  if (!definition) {
    await finish(job, { error: new Error(`No handler for ${job.name}`) })
    return
  }
  const timer = setInterval(
    () => void heartbeat(job).catch(error => console.error('[queue heartbeat]', safeError(error))),
    Math.max(5_000, leaseMs(job.name) / 3),
  )
  timer.unref()
  await announce(job.account_id, job.name, 'running')
  try {
    const payload = JSON.parse(job.payload || '{}')
    const work = () => definition.run(payload)
    const result = await (job.account_id ? withAccount(job.account_id, work) : work())
    await finish(job, { result })
  } catch (error) {
    if (!(error instanceof RetryLater)) console.error(`[${job.name}] ${safeError(error)}`)
    await finish(job, { error })
  } finally {
    clearInterval(timer)
    await announce(job.account_id, job.name, 'finished')
  }
}

/** Jobs whose process died mid-run: retry them, or fail them once out of attempts. */
export async function recoverExpiredJobs(now = Date.now()) {
  const expired = await q()
    .prepare(
      `SELECT id,singleton_key,attempts,max_attempts FROM queue.jobs WHERE state='running' AND locked_until<?`,
    )
    .all<{ id: number; singleton_key: string | null; attempts: number; max_attempts: number }>(now)
  for (const job of expired) {
    const retry = job.attempts < job.max_attempts
    const waiting = job.singleton_key
      ? await q()
          .prepare("SELECT 1 AS found FROM queue.jobs WHERE state='queued' AND singleton_key=?")
          .get(job.singleton_key)
      : null
    await q()
      .prepare(
        `UPDATE queue.jobs SET state=?,error='The worker stopped before finishing',finished_at=?,locked_until=NULL,locked_by=NULL
      WHERE id=? AND state='running'`,
      )
      .run(
        retry && !waiting ? 'queued' : waiting ? 'cancelled' : 'failed',
        retry && !waiting ? null : now,
        job.id,
      )
  }
  return expired.length
}

/** Finished jobs double as schedule history, so keep successes for a week and failures for a month. */
export async function pruneJobs(now = Date.now()) {
  return (
    await q()
      .prepare(
        `DELETE FROM queue.jobs WHERE (state IN ('done','cancelled') AND finished_at<?) OR (state='failed' AND finished_at<?)`,
      )
      .run(now - 7 * 86_400_000, now - 30 * 86_400_000)
  ).changes
}

/** When a job with this key last finished, successfully or out of retries, for interval schedules. */
export async function lastFinished(singletonKey: string) {
  const row = await q()
    .prepare(
      "SELECT max(finished_at) AS at FROM queue.jobs WHERE singleton_key=? AND state IN ('done','failed')",
    )
    .get<{ at: number | null }>(singletonKey)
  return row?.at ?? null
}
/** Whether a copy with this key is waiting or running. */
export async function isPending(singletonKey: string) {
  return !!(await q()
    .prepare(
      "SELECT 1 AS found FROM queue.jobs WHERE singleton_key=? AND state IN ('queued','running') LIMIT 1",
    )
    .get(singletonKey))
}

export async function queueCounts() {
  return await q()
    .prepare(
      `SELECT name,state,count(*)::int AS count FROM queue.jobs
    WHERE state IN ('queued','running') OR finished_at>? GROUP BY name,state ORDER BY name,state`,
    )
    .all<{ name: string; state: string; count: number }>(Date.now() - 86_400_000)
}

// ---- Worker -------------------------------------------------------------------------------------

let wakeUp: (() => void) | undefined
function wake() {
  wakeUp?.()
}

export type QueueWorker = { stop: () => Promise<void>; id: string }

/**
 * Keeps up to `concurrency` jobs running. It sleeps until a NOTIFY from any process, the next
 * delayed job, or a short poll, whichever comes first, so delayed jobs start on time.
 */
export async function startQueueWorker(options: { concurrency?: number; perAccount?: number } = {}) {
  const id = `${process.pid}:${randomUUID().slice(0, 8)}`
  const concurrency = options.concurrency ?? 4
  const running = new Set<Promise<void>>()
  let stopped = false
  let lastRecovery = 0
  const subscription = await postgres()
    .listen(channel, () => wake())
    .catch(error => {
      console.error('[queue] LISTEN failed; polling instead', safeError(error))
      return null
    })

  const loop = async () => {
    while (!stopped) {
      try {
        if (Date.now() - lastRecovery > 30_000) {
          lastRecovery = Date.now()
          await recoverExpiredJobs()
        }
        const jobs = await claimJobs(concurrency - running.size, id, undefined, options.perAccount)
        for (const job of jobs) {
          const task = runJob(job).finally(() => {
            running.delete(task)
            wake()
          })
          running.add(task)
        }
        if (jobs.length && running.size < concurrency) continue
      } catch (error) {
        console.error('[queue]', safeError(error))
      }
      await idle(running.size >= concurrency ? 60_000 : await nextDelay())
    }
  }
  const idle = (ms: number) =>
    new Promise<void>(resolve => {
      const timer = setTimeout(done, ms)
      timer.unref()
      function done() {
        clearTimeout(timer)
        if (wakeUp === done) wakeUp = undefined
        resolve()
      }
      wakeUp = done
    })
  const finished = loop()

  return {
    id,
    async stop() {
      stopped = true
      wake()
      await subscription?.unlisten().catch(() => {})
      await finished
      // Running jobs keep their leases; give them a moment, then leave the rest to lease recovery.
      await Promise.race([
        Promise.allSettled([...running]),
        new Promise(resolve => setTimeout(resolve, 10_000)),
      ])
    },
  } satisfies QueueWorker
}

async function nextDelay() {
  const row = await q()
    .prepare("SELECT min(run_at) AS at FROM queue.jobs WHERE state='queued'")
    .get<{ at: number | null }>()
    .catch(() => null)
  const poll = 5_000
  if (!row?.at) return poll
  return Math.max(50, Math.min(poll, row.at - Date.now()))
}

// ---- Per-account view ---------------------------------------------------------------------------

export type QueueJobSummary = {
  name: string
  queued: number
  running: number
  done: number
  failed: number
  retried: number
  nextRunAt: number | null
  averageMs: number | null
  last: {
    state: 'done' | 'failed'
    finishedAt: number
    durationMs: number | null
    error: string | null
  } | null
}
export type QueueJobRow = {
  id: number
  name: string
  state: string
  attempts: number
  maxAttempts: number
  runAt: number
  startedAt: number | null
  finishedAt: number | null
  error: string | null
  processed: number | null
}
export type AccountQueue = {
  jobs: QueueJobSummary[]
  active: QueueJobRow[]
  recent: QueueJobRow[]
  totals: { queued: number; running: number; done: number; failed: number }
  since: number
}

const rowColumns = `id,name,state,attempts,max_attempts,run_at,started_at,finished_at,error,
  CASE WHEN jsonb_typeof(result->'processed')='number' THEN (result->>'processed')::float END AS processed`
type RawRow = Omit<QueueJobRow, 'maxAttempts' | 'runAt' | 'startedAt' | 'finishedAt'> & {
  max_attempts: number
  run_at: number
  started_at: number | null
  finished_at: number | null
}
const toRow = (row: RawRow): QueueJobRow => ({
  id: row.id,
  name: row.name,
  state: row.state,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  runAt: row.run_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  error: row.error,
  processed: row.processed,
})

/**
 * One account's background work for Settings → System and Activity. The queue table sits outside
 * row-level security, so every query here filters by account explicitly.
 */
export async function accountQueue(accountId: string, now = Date.now()): Promise<AccountQueue> {
  const since = now - 86_400_000
  const stats = await q()
    .prepare(
      `SELECT name,
      count(*) FILTER (WHERE state='queued')::int AS queued,
      count(*) FILTER (WHERE state='running')::int AS running,
      count(*) FILTER (WHERE state='done' AND finished_at>?)::int AS done,
      count(*) FILTER (WHERE state='failed' AND finished_at>?)::int AS failed,
      count(*) FILTER (WHERE state IN ('done','failed') AND attempts>1 AND finished_at>?)::int AS retried,
      min(run_at) FILTER (WHERE state='queued') AS next_run_at,
      avg(finished_at-started_at) FILTER (WHERE state='done' AND finished_at>?)::float AS average_ms
    FROM queue.jobs WHERE account_id=? GROUP BY name ORDER BY name`,
    )
    .all<
      Omit<QueueJobSummary, 'last' | 'nextRunAt' | 'averageMs'> & {
        next_run_at: number | null
        average_ms: number | null
      }
    >(since, since, since, since, accountId)
  const last = await q()
    .prepare(
      `SELECT DISTINCT ON (name) name,state,finished_at,finished_at-started_at AS duration,error
    FROM queue.jobs WHERE account_id=? AND state IN ('done','failed') ORDER BY name,finished_at DESC`,
    )
    .all<{
      name: string
      state: 'done' | 'failed'
      finished_at: number
      duration: number | null
      error: string | null
    }>(accountId)
  const active = await q()
    .prepare(
      `SELECT ${rowColumns} FROM queue.jobs WHERE account_id=? AND state IN ('queued','running')
    ORDER BY state='running' DESC,run_at,id LIMIT 20`,
    )
    .all<RawRow>(accountId)
  const recent = await q()
    .prepare(
      `SELECT ${rowColumns} FROM queue.jobs WHERE account_id=? AND state IN ('done','failed')
    ORDER BY finished_at DESC LIMIT 25`,
    )
    .all<RawRow>(accountId)
  const jobs = stats.map(({ next_run_at, average_ms, ...row }) => {
    const previous = last.find(item => item.name === row.name)
    return {
      ...row,
      nextRunAt: next_run_at,
      averageMs: average_ms === null ? null : Math.round(average_ms),
      last: previous
        ? {
            state: previous.state,
            finishedAt: previous.finished_at,
            durationMs: previous.duration,
            error: previous.error,
          }
        : null,
    }
  })
  const sum = (key: 'queued' | 'running' | 'done' | 'failed') =>
    jobs.reduce((total, job) => total + job[key], 0)
  return {
    jobs,
    active: active.map(toRow),
    recent: recent.map(toRow),
    totals: { queued: sum('queued'), running: sum('running'), done: sum('done'), failed: sum('failed') },
    since,
  }
}
