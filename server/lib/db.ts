import Database from './sqlite'
import * as sqliteVec from 'sqlite-vec'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { config, databasePath } from './config'
import { migrateDatabase } from '../database/migrator'
import { indexMigrations } from '../database/migrations'
import { currentAccount, credentials } from './accounts'

const instances = new Map<string, Database>()
export function db() {
  const path = currentAccount()?.database_path || databasePath
  if (instances.has(path)) return instances.get(path)!
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const sql = new Database(path, { create: true })
  chmodSync(path, 0o600)
  sql.pragma('journal_mode = WAL')
  sql.pragma('foreign_keys = ON')
  sql.pragma('busy_timeout = 5000')
  sqliteVec.load(sql)
  try {
    migrateDatabase(sql, 'index', indexMigrations)
    instances.set(path, sql)
    return sql
  } catch (error) {
    sql.close()
    throw error
  }
}

export function transaction<T>(fn: () => T): T {
  return db().transaction(fn).immediate()
}
export function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
export async function withLease<T>(name: string, fn: () => Promise<T>): Promise<T | { skipped: true }> {
  const owner = randomUUID()
  const acquire = db().prepare(`INSERT INTO leases(name,owner,expires_at) VALUES(?,?,?)
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE leases.expires_at < ?`)
  if (!acquire.run(name, owner, Date.now() + 90_000, Date.now()).changes) return { skipped: true }
  const heartbeat = setInterval(
    () =>
      db()
        .prepare('UPDATE leases SET expires_at=? WHERE name=? AND owner=?')
        .run(Date.now() + 90_000, name, owner),
    20_000,
  )
  heartbeat.unref()
  try {
    return await fn()
  } finally {
    clearInterval(heartbeat)
    db().prepare('DELETE FROM leases WHERE name=? AND owner=?').run(name, owner)
  }
}

export function safeError(error: unknown) {
  let message = error instanceof Error ? error.message : 'Unknown error'
  let stored: string[] = []
  try {
    const saved = credentials()
    stored = [
      saved.mail.password,
      saved.nextcloud?.password || '',
      saved.ai?.apiKey || '',
      saved.smtp?.password || '',
    ]
    const groupware = saved.groupware
    if (groupware?.provider === 'nextcloud') stored.push(groupware.nextcloud.password)
    if (groupware?.provider === 'generic') {
      stored.push(groupware.caldav?.password || '', groupware.carddav?.password || '')
    }
  } catch {
    // No stored connection yet; environment secrets are still redacted below.
  }
  for (const secret of [config.IMAP_PASSWORD, config.NEXTCLOUD_PASSWORD, config.MCP_API_TOKEN, ...stored]) {
    if (secret) message = message.replaceAll(secret, '[redacted]')
  }
  return message.slice(0, 500)
}
