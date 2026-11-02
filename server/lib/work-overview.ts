import { db } from './db'
import { workKinds, type WorkKind, type WorkSummary } from '../../shared/work-items'

type CountRow = WorkSummary['counts'] & { kind: WorkKind; next_at: number | null; oldest_at: number | null }
type ProblemRow = Omit<WorkSummary['problems'][number], 'retryAt'> & { kind: WorkKind; retry_at: number }

/** Every kind of work item for Activity, with the latest problems named by the message they concern. */
export async function workOverview(now = Date.now()): Promise<WorkSummary[]> {
  const since = now - 86_400_000
  const counts = await db()
    .prepare(
      `SELECT kind,
        count(*) FILTER (WHERE state='queued')::int AS waiting,
        count(*) FILTER (WHERE state='running')::int AS running,
        count(*) FILTER (WHERE state='retry')::int AS retrying,
        count(*) FILTER (WHERE state='failed')::int AS failed,
        count(*) FILTER (WHERE state='done' AND completed_at>?)::int AS done,
        count(*) FILTER (WHERE state='cancelled' AND completed_at>?)::int AS cancelled,
        min(available_at) FILTER (WHERE state IN ('queued','retry')) AS next_at,
        min(created_at) FILTER (WHERE state IN ('queued','retry','running')) AS oldest_at
      FROM work_items GROUP BY kind`,
    )
    .all<CountRow>(since, since)
  // The message behind each item: a chunk's message, a message identity, or a push arrival.
  const problems = await db()
    .prepare(
      `SELECT w.id,w.kind,w.state,w.error,w.attempts,w.updated_at AS at,w.available_at AS retry_at,
        coalesce(
          (SELECT m.subject FROM chunks c JOIN messages m ON m.id=c.message_id WHERE w.kind='embed' AND c.id=w.ref),
          (SELECT m.subject FROM messages m WHERE w.kind IN ('classify','mirror') AND m.identity=w.subject LIMIT 1),
          (SELECT m.subject FROM mail_arrivals a JOIN messages m ON m.id=a.message_id
            WHERE w.kind='notify' AND a.id=w.subject)
        ) AS title,
        (SELECT t.name FROM mail_tags t WHERE w.kind='mirror' AND t.id=w.ref) AS label
      FROM (SELECT *,row_number() OVER (PARTITION BY kind ORDER BY updated_at DESC) AS n
        FROM work_items WHERE state IN ('retry','failed')) w
      WHERE w.n<=5 ORDER BY w.updated_at DESC`,
    )
    .all<ProblemRow>()
  return workKinds.map(kind => {
    const row = counts.find(item => item.kind === kind)
    return {
      kind,
      counts: {
        waiting: row?.waiting ?? 0,
        running: row?.running ?? 0,
        retrying: row?.retrying ?? 0,
        failed: row?.failed ?? 0,
        done: row?.done ?? 0,
        cancelled: row?.cancelled ?? 0,
      },
      nextAt: row?.next_at ?? null,
      oldestAt: row?.oldest_at ?? null,
      problems: problems
        .filter(item => item.kind === kind)
        .map(({ kind: _kind, retry_at, ...item }) => ({
          ...item,
          error: item.error || 'Unknown error',
          retryAt: item.state === 'retry' ? retry_at : null,
        })),
    }
  })
}
