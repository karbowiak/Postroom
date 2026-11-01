import type { PostgresInfo, SystemInfo } from '../../shared/system-info'
import { config } from './config'
import { db } from './db'
import { databaseAccountId, postgres } from './postgres'
import { databaseActivity } from './database-activity'
import { accountStorage } from './account-storage'
import { postgresMigrationStatus } from '../database/postgres/migrator'

export async function postgresInfo(): Promise<{ postgres: PostgresInfo; storage: SystemInfo['storage'] }> {
  const [storage, extensions, server, migrations] = await Promise.all([
    accountStorage(),
    db()
      .prepare(
        "SELECT extname AS name,extversion AS version FROM pg_extension WHERE extname!='plpgsql' ORDER BY extname",
      )
      .all<{ name: string; version: string }>(),
    db().prepare("SELECT current_setting('server_version') AS version").one<{ version: string }>(),
    postgresMigrationStatus(postgres()),
  ])
  return {
    storage,
    postgres: {
      version: server.version.split(' ')[0]!,
      driver: 'Bun.SQL',
      poolLimit: config.DATABASE_POOL_SIZE,
      activity: databaseActivity(databaseAccountId()!),
      extensions,
      migrations: {
        applied: migrations.applied.length,
        pending: migrations.pending.length,
        lastAppliedAt: migrations.applied.at(-1)?.applied_at.toISOString() || null,
      },
    },
  }
}
