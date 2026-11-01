import { createHash, randomUUID } from 'node:crypto'
import { config } from './config'
import { accountDatabase } from './postgres'
import { redactionSecrets } from './secret-redaction'
import { startPolling } from './polling'
export function db() {
  accountDatabase.assertScope()
  return accountDatabase
}
export async function transaction<T>(work: () => T | Promise<T>): Promise<T> {
  return await db().transaction(work).immediate()
}
export function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
export async function withLease<T>(
  name: string,
  work: () => Promise<T>,
  owner: string = randomUUID(),
): Promise<
  | T
  | {
      skipped: true
    }
> {
  const acquired = await db()
    .prepare(
      `INSERT INTO leases(name,owner,expires_at) VALUES(?,?,?)
    ON CONFLICT(account_id,name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE leases.expires_at < ?`,
    )
    .run(name, owner, Date.now() + 90000, Date.now())
  if (!acquired.changes) return { skipped: true }
  const stopHeartbeat = startPolling(
    () =>
      db()
        .prepare('UPDATE leases SET expires_at=? WHERE name=? AND owner=?')
        .run(Date.now() + 90000, name, owner),
    20000,
    error => console.error('[lease]', safeError(error)),
  )
  try {
    return await work()
  } finally {
    await stopHeartbeat()
    await db().prepare('DELETE FROM leases WHERE name=? AND owner=?').run(name, owner)
  }
}
export function safeError(error: unknown) {
  let message = error instanceof Error ? error.message : 'Unknown error'
  for (const secret of [
    config.IMAP_PASSWORD,
    config.NEXTCLOUD_PASSWORD,
    config.MCP_API_TOKEN,
    ...redactionSecrets(),
  ]) {
    if (secret) message = message.replaceAll(secret, '[redacted]')
  }
  return message.slice(0, 500)
}
