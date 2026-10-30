import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from '../server/lib/sqlite'
import { databasePath } from '../server/lib/config'
import { authDb, listAccounts, registryPath } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { accountMigrations, indexMigrations } from '../server/database/migrations'
import { migrationStatus, type DatabaseScope, type Migration } from '../server/database/migrator'

const command = process.argv[2] || 'status'
if (!['status', 'migrate'].includes(command)) throw new Error('Usage: bun scripts/database.ts status|migrate')
if (command === 'migrate') {
  authDb()
  for (const account of listAccounts()) withAccount(account.id, () => db())
}
function report(path: string, scope: DatabaseScope, migrations: readonly Migration[], accountId?: string) {
  if (!existsSync(path)) {
    console.log(
      JSON.stringify({
        scope,
        accountId,
        database: path,
        exists: false,
        applied: [],
        pending: migrations.map(item => item.id),
      }),
    )
    return
  }
  const sql = new Database(path, { readonly: true })
  try {
    const status = migrationStatus(sql, scope, migrations)
    console.log(
      JSON.stringify({
        ...status,
        applied: status.applied.map(({ id, applied_at, duration_ms }) => ({
          id,
          appliedAt: new Date(applied_at).toISOString(),
          durationMs: duration_ms,
        })),
        accountId,
        database: path,
      }),
    )
    if (!status.valid) process.exitCode = 1
  } finally {
    sql.close()
  }
}
report(registryPath, 'accounts', accountMigrations)
if (existsSync(registryPath)) {
  // Status must not call authDb(): even its schema/config initialization writes.
  const registry = new Database(registryPath, { readonly: true })
  try {
    if (registry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get()) {
      for (const account of registry
        .prepare('SELECT id,database_path FROM accounts ORDER BY created_at')
        .all() as { id: string; database_path: string }[]) {
        report(resolve(account.database_path), 'index', indexMigrations, account.id)
      }
    }
  } finally {
    registry.close()
  }
} else if (existsSync(databasePath)) {
  report(databasePath, 'index', indexMigrations)
}
