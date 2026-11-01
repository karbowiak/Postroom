import { db } from './db'

export interface SyncRun {
  id: string
  source: string
  status: string
  started_at: string
  finished_at: string | null
  processed: number
  detail: string | null
  error: string | null
}

/** A history row alone is not evidence that its worker is still running. */
export async function syncRunHistory(): Promise<SyncRun[]> {
  return db()
    .prepare(
      `SELECT r.id,r.source,r.started_at,r.finished_at,r.processed,r.detail,r.error,
    CASE WHEN r.status='running' AND NOT EXISTS(
      SELECT 1 FROM leases l WHERE l.account_id=r.account_id AND l.owner=r.id AND l.expires_at>?
    ) THEN 'interrupted' ELSE r.status END AS status
    FROM sync_runs r ORDER BY r.started_at DESC LIMIT 30`,
    )
    .all<SyncRun>(Date.now())
}

export async function recoverSyncRuns() {
  return db()
    .prepare(
      `UPDATE sync_runs r SET status='interrupted',finished_at=? WHERE r.status='running'
    AND NOT EXISTS(SELECT 1 FROM leases l
      WHERE l.account_id=r.account_id AND l.owner=r.id AND l.expires_at>?)`,
    )
    .run(new Date().toISOString(), Date.now())
}
