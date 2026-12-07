import { createHash } from 'node:crypto'
import type { SQL } from 'bun'
import { initialMigration } from './0001-initial'
import { queryIndexesMigration } from './0002-query-indexes'
import { referenceIndexesMigration } from './0003-reference-indexes'
import { liveNotificationsMigration } from './0004-live-notifications'
import { jobQueueMigration } from './0005-job-queue'
import { usersMigration } from './0006-users'
import { accountManagementMigration } from './0007-account-management'
import { groupwareAccountsMigration } from './0008-groupware-accounts'
import { mailAccountsMigration } from './0009-mail-accounts'
import { userKeysMigration } from './0010-user-keys'
import { connectedAccountsMigration } from './0011-connected-accounts'
import { workItemsMigration } from './0012-work-items'
import { senderVerdictMigration } from './0013-sender-verdict'
import { serviceOwnershipMigration } from './0015-service-ownership'
import { mcpAccessMigration } from './0016-mcp-access'
import { eventPlacesMigration } from './0017-event-places'
import { inlineAttachmentsMigration } from './0018-inline-attachments'
import { fileAttachmentsMigration } from './0019-file-attachments'
import { nativePushMigration } from './0020-native-push'
import { tagPriorityMigration } from './0021-tag-priority'
import { mailTriageMigration } from './0022-mail-triage'
import { desktopNotificationsMigration } from './0023-desktop-notifications'
import { mailArrivalAnnouncementsMigration } from './0024-mail-arrival-announcements'
import { mailCardFactsMigration } from './0025-mail-card-facts'
import { mcpCredentialMetadataMigration } from './0026-mcp-credential-metadata'
import { mailReporterMigration } from './0027-mail-reporter'
import { mailPublicKeysMigration } from './0028-mail-public-keys'
import { mailCardImagesMigration } from './0029-mail-card-images'
export interface PostgresMigration {
  id: string
  sql: string
}
interface AppliedMigration {
  id: string
  checksum: string
  applied_at: Date
  duration_ms: number
}
export const postgresMigrations: readonly PostgresMigration[] = [
  initialMigration,
  queryIndexesMigration,
  referenceIndexesMigration,
  liveNotificationsMigration,
  jobQueueMigration,
  usersMigration,
  accountManagementMigration,
  groupwareAccountsMigration,
  mailAccountsMigration,
  userKeysMigration,
  connectedAccountsMigration,
  workItemsMigration,
  senderVerdictMigration,
  serviceOwnershipMigration,
  mcpAccessMigration,
  eventPlacesMigration,
  inlineAttachmentsMigration,
  fileAttachmentsMigration,
  nativePushMigration,
  tagPriorityMigration,
  mailTriageMigration,
  desktopNotificationsMigration,
  mailArrivalAnnouncementsMigration,
  mailCardFactsMigration,
  mcpCredentialMetadataMigration,
  mailReporterMigration,
  mailPublicKeysMigration,
  mailCardImagesMigration,
]
export function postgresMigrationChecksum(migration: PostgresMigration) {
  return createHash('sha256').update(JSON.stringify(migration)).digest('hex')
}
function validateManifest(migrations: readonly PostgresMigration[]) {
  let previous = ''
  for (const migration of migrations) {
    if (!/^\d{4}_[a-z0-9_]+$/.test(migration.id) || migration.id <= previous) {
      throw new Error('Migrations must have unique, ascending numbered IDs')
    }
    previous = migration.id
  }
}
function verifyHistory(applied: AppliedMigration[], migrations: readonly PostgresMigration[]) {
  for (const [index, record] of applied.entries()) {
    const expected = migrations[index]
    if (!expected || record.id !== expected.id) {
      throw new Error(`Unknown or out-of-order PostgreSQL migration ${record.id}`)
    }
    if (record.checksum !== postgresMigrationChecksum(expected)) {
      throw new Error(`Applied migration ${record.id} has changed; restore it and add a new migration`)
    }
  }
}
/** A read-only status operation; it never creates the journal or applies migrations. */
export async function postgresMigrationStatus(sql: SQL, migrations = postgresMigrations) {
  validateManifest(migrations)
  const [table] = await sql`SELECT to_regclass('public._postroom_migrations') AS name`
  const applied: AppliedMigration[] = table?.name
    ? await sql`SELECT id,checksum,applied_at,duration_ms FROM public._postroom_migrations ORDER BY id`
    : []
  verifyHistory(applied, migrations)
  return { applied, pending: migrations.slice(applied.length).map(migration => migration.id) }
}
/** The lock and every pending migration share one connection and one atomic transaction. */
export async function migratePostgres(sql: SQL, migrations = postgresMigrations) {
  validateManifest(migrations)
  await sql.begin(async transaction => {
    await transaction`SELECT pg_advisory_xact_lock(hashtextextended('postroom:migrations',0))`
    await transaction`
      CREATE TABLE IF NOT EXISTS public._postroom_migrations (
        id text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now(),
        duration_ms integer NOT NULL
      )
    `
    const { applied } = await postgresMigrationStatus(transaction, migrations)
    for (const migration of migrations.slice(applied.length)) {
      const started = Date.now()
      await transaction.unsafe(migration.sql).simple()
      await transaction`
        INSERT INTO public._postroom_migrations(id,checksum,duration_ms)
        VALUES(${migration.id},${postgresMigrationChecksum(migration)},${Date.now() - started})
      `
    }
  })
  return postgresMigrationStatus(sql, migrations)
}
