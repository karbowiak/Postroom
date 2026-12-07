import { randomUUID } from 'node:crypto'
import { db, transaction } from './db'
import type { WorkKind } from '../../shared/work-items'
import type { SqlParameter } from './postgres'

/**
 * Work items: the small units background jobs drain in batches (see migration 0012). One table and
 * one set of rules for every kind: an item is claimed with a lease, finished or failed by whoever
 * holds that lease, retried with back-off until it runs out of attempts, and kept for a while
 * afterwards so Activity can show what happened.
 */
export type { WorkKind }
export const workStates = ['queued', 'running', 'retry', 'failed', 'done', 'cancelled'] as const
export type WorkState = (typeof workStates)[number]
export type WorkItem = {
  id: number
  kind: WorkKind
  item_key: string
  scope: string
  ref: number | null
  subject: string
  detail: string
  attempts: number
  lease_token: string
  error: string | null
}
export type WorkInput = {
  key: string
  scope?: string
  ref?: number | null
  subject?: string
  detail?: string
  /** When it may run; now unless later. */
  at?: number
}

const policies: Record<
  WorkKind,
  { attempts: number; leaseMs: number; backoff: (attempt: number) => number }
> = {
  embed: { attempts: 5, leaseMs: 300_000, backoff: n => Math.min(3600, 15 * 2 ** n) * 1000 },
  classify: { attempts: 3, leaseMs: 120_000, backoff: n => 30_000 * 2 ** (n - 1) },
  mirror: { attempts: 5, leaseMs: 60_000, backoff: n => Math.min(300_000, 5000 * 2 ** (n - 1)) },
  notify: { attempts: 5, leaseMs: 60_000, backoff: n => Math.min(300_000, 5000 * 2 ** (n - 1)) },
  card: { attempts: 3, leaseMs: 120_000, backoff: n => 30_000 * 2 ** (n - 1) },
}
const columns = 'id,kind,item_key,scope,ref,subject,detail,attempts,lease_token,error'
const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',')

/**
 * Adds work. An item already there is left alone unless `requeue` says otherwise: `stopped` revives
 * failed and cancelled items, `always` starts any item over (its holder's lease no longer counts).
 */
export async function enqueueWork(
  kind: WorkKind,
  items: WorkInput[],
  requeue: 'never' | 'stopped' | 'always' = 'never',
) {
  const now = Date.now()
  const conflict =
    requeue === 'never'
      ? 'DO NOTHING'
      : `DO UPDATE SET state='queued',attempts=0,error=NULL,lease_token=NULL,lease_until=NULL,completed_at=NULL,
        available_at=excluded.available_at,updated_at=excluded.updated_at${
          requeue === 'stopped' ? " WHERE work_items.state IN ('failed','cancelled')" : ''
        }`
  let changed = 0
  for (let start = 0; start < items.length; start += 400) {
    const batch = items.slice(start, start + 400)
    changed += (
      await db()
        .prepare(
          `INSERT INTO work_items(kind,item_key,scope,ref,subject,detail,available_at,created_at,updated_at)
           VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')}
           ON CONFLICT(account_id,kind,item_key) ${conflict}`,
        )
        .run(
          ...batch.flatMap(item => [
            kind,
            item.key,
            item.scope ?? '',
            item.ref ?? null,
            item.subject ?? '',
            item.detail ?? '',
            item.at ?? now,
            now,
            now,
          ]),
        )
    ).changes
  }
  return changed
}

/** Claims up to `limit` items that are due, oldest first; items whose holder vanished retry. */
export async function claimWork(
  kind: WorkKind,
  limit: number,
  scope?: string,
  filter?: { sql: string; params: SqlParameter[] },
): Promise<WorkItem[]> {
  const policy = policies[kind]
  return await transaction(async () => {
    const now = Date.now()
    await db()
      .prepare(
        `UPDATE work_items SET state=CASE WHEN attempts>=? THEN 'failed' ELSE 'retry' END,
        error=coalesce(error,'The worker stopped before finishing.'),lease_token=NULL,lease_until=NULL,updated_at=?
        WHERE kind=? AND state='running' AND lease_until<?`,
      )
      .run(policy.attempts, now, kind, now)
    const due = await db()
      .prepare(
        `SELECT ${columns} FROM work_items
        WHERE kind=? AND state IN ('queued','retry') AND available_at<=? ${scope === undefined ? '' : 'AND scope=?'}
        ${filter ? `AND (${filter.sql})` : ''}
        ORDER BY available_at,id LIMIT ? FOR UPDATE SKIP LOCKED`,
      )
      .all<WorkItem>(kind, now, ...(scope === undefined ? [] : [scope]), ...(filter?.params ?? []), limit)
    if (!due.length) return due
    const token = randomUUID()
    await db()
      .prepare(
        `UPDATE work_items SET state='running',attempts=attempts+1,lease_token=?,lease_until=?,updated_at=?
        WHERE id IN (${placeholders(due.length)})`,
      )
      .run(token, now + policy.leaseMs, now, ...due.map(item => item.id))
    return due.map(item => ({ ...item, attempts: item.attempts + 1, lease_token: token }))
  })
}

/** Items still held by these leases, as JSON for one statement. */
const held = (items: WorkItem[]) =>
  JSON.stringify(items.map(item => ({ id: item.id, token: item.lease_token })))

/** Finishes held items as done (or cancelled, with a reason); returns the ids it finished. */
export async function finishWork(items: WorkItem[], state: 'done' | 'cancelled' = 'done', reason?: string) {
  if (!items.length) return []
  const now = Date.now()
  const rows = await db()
    .prepare(
      `UPDATE work_items w SET state=?,error=?,lease_token=NULL,lease_until=NULL,completed_at=?,updated_at=?
      FROM jsonb_to_recordset(?::text::jsonb) AS h(id bigint,token text)
      WHERE w.id=h.id AND w.lease_token=h.token AND w.state='running' RETURNING w.id`,
    )
    .all<{ id: number }>(state, reason ?? null, now, now, held(items))
  return rows.map(row => row.id)
}

/** Fails held items: they retry after a back-off, or fail for good when out of attempts or `final`. */
export async function failWork(items: WorkItem[], error: string, final = false) {
  if (!items.length) return
  const now = Date.now()
  const failures = items.map(item => {
    const policy = policies[item.kind]
    const out = final || item.attempts >= policy.attempts
    return {
      id: item.id,
      token: item.lease_token,
      state: out ? 'failed' : 'retry',
      available_at: now + policy.backoff(item.attempts),
      completed_at: out ? now : null,
    }
  })
  await db()
    .prepare(
      `UPDATE work_items w SET state=h.state,error=?,available_at=h.available_at,
      lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=h.completed_at
    FROM jsonb_to_recordset(?::text::jsonb) AS h(id bigint,token text,state text,available_at bigint,completed_at bigint)
    WHERE w.id=h.id AND w.lease_token=h.token AND w.state='running'`,
    )
    .run(error, now, JSON.stringify(failures))
}

/** Keeps leases alive while long work (a model request) is still going. */
export async function holdWork(items: WorkItem[]) {
  if (!items.length) return
  await db()
    .prepare(
      `UPDATE work_items w SET lease_until=h.lease_until
      FROM jsonb_to_recordset(?::text::jsonb) AS h(id bigint,token text,lease_until bigint)
      WHERE w.id=h.id AND w.lease_token=h.token AND w.state='running'`,
    )
    .run(
      JSON.stringify(
        items.map(item => ({
          id: item.id,
          token: item.lease_token,
          lease_until: Date.now() + policies[item.kind].leaseMs,
        })),
      ),
    )
}

/** Cancels unfinished items matching a condition on `work_items`, e.g. work that no longer applies. */
export async function cancelWork(
  kind: WorkKind,
  condition: string,
  params: SqlParameter[],
  reason: string | null,
) {
  const now = Date.now()
  return (
    await db()
      .prepare(
        `UPDATE work_items SET state='cancelled',error=?,lease_token=NULL,lease_until=NULL,completed_at=?,updated_at=?
        WHERE kind=? AND state IN ('queued','retry','failed','running') AND (${condition})`,
      )
      .run(reason, now, now, kind, ...params)
  ).changes
}

/** Whether any item is due: waiting and ready, or held by a worker whose lease ran out. */
export async function workDue(kind: WorkKind, scope?: string) {
  const now = Date.now()
  return !!(await db()
    .prepare(
      `SELECT 1 AS due FROM work_items WHERE kind=? ${scope === undefined ? '' : 'AND scope=?'}
      AND ((state IN ('queued','retry') AND available_at<=?) OR (state='running' AND lease_until<?)) LIMIT 1`,
    )
    .get(kind, ...(scope === undefined ? [] : [scope]), now, now))
}
/** Item counts by state; `scope` narrows to one index or revision. */
export async function workCounts(kind: WorkKind, scope?: string) {
  const counts = Object.fromEntries(workStates.map(state => [state, 0])) as Record<WorkState, number>
  const rows = await db()
    .prepare(
      `SELECT state,count(*)::int AS n FROM work_items WHERE kind=? ${scope === undefined ? '' : 'AND scope=?'}
      GROUP BY state`,
    )
    .all<{ state: WorkState; n: number }>(kind, ...(scope === undefined ? [] : [scope]))
  for (const row of rows) counts[row.state] = row.n
  return counts
}

/** Starts failed items over, of one kind or all; returns how many. */
export async function retryWork(kind?: WorkKind) {
  const now = Date.now()
  return (
    await db()
      .prepare(
        `UPDATE work_items SET state='queued',attempts=0,error=NULL,available_at=?,completed_at=NULL,updated_at=?
        WHERE state='failed' ${kind ? 'AND kind=?' : ''}`,
      )
      .run(now, now, ...(kind ? [kind] : []))
  ).changes
}

/** Forgets finished items after a week; failures stay until retried or the work disappears. */
export async function pruneWork(now = Date.now()) {
  return (
    await db()
      .prepare(
        `DELETE FROM work_items WHERE (state IN ('done','cancelled') AND completed_at<?)
        OR (kind='notify' AND scope='desktop' AND state='queued' AND created_at<?)`,
      )
      .run(now - 7 * 86_400_000, now - 3_600_000)
  ).changes
}
