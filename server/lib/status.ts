import { db } from './db'
import { publicUrl } from './config'
import { embeddingSettings, embeddingIndex } from './embedding-config'
import { queueStatus } from './queue'
import { embeddingState } from './embeddings'
import { aiSettings, classificationStatus } from './ai'
import { liveMailStatus } from './live-mail'
import { currentAccount } from './accounts'
import { davCredentials, groupwareConnection } from './groupware-config'
import { mailRoleGroups } from './mail-collections'
import { queueCount } from './mail-queue'
import { groupwarePreferences } from './groupware-preferences'
import { groupwareScheduleLabel } from '../../shared/groupware'
import { syncRunHistory } from './sync-runs'
export type { SyncRun } from './sync-runs'
export interface MailboxStatus {
  id: number
  path: string
  name: string
  remote_count: number
  synced_at: string | null
  error: string | null
  indexed: number
  unread: number
  delimiter: string
  selectable: number
  special_use: string | null
}
export async function status() {
  const [embedding, classifier, account, connection, preferences] = await Promise.all([
    embeddingSettings(),
    aiSettings(),
    currentAccount(),
    groupwareConnection(),
    groupwarePreferences(),
  ])
  const mailboxes = (await db()
    .prepare(
      `SELECT b.id,b.path,b.name,b.remote_count,b.synced_at,b.error,b.delimiter,b.selectable,b.special_use,b.indexed_count AS indexed,b.unread_count AS unread FROM mailboxes b ORDER BY b.path`,
    )
    .all<MailboxStatus>()) as MailboxStatus[]
  const embeddingQueue = await queueStatus(embedding)
  const embeddingRuntime = await embeddingState(account!.id)
  return {
    account: { id: account!.id, email: account!.email },
    runtime: {
      name: process.versions.bun ? 'Bun' : 'Node.js',
      version: process.versions.bun || process.versions.node,
    },
    mail: {
      live: await liveMailStatus(),
      messages: mailboxes.reduce((total, box) => total + box.indexed, 0),
      remoteMessages: mailboxes.reduce((total, box) => total + box.remote_count, 0),
      collections: await Promise.all(
        (await mailRoleGroups(mailboxes)).map(async group => ({
          ...group,
          count:
            group.role === 'drafts' || group.role === 'outbox'
              ? await queueCount(group.role, group.paths)
              : group.count,
        })),
      ),
      mailboxes,
    },
    groupware: {
      preferences,
      configured: !!connection,
      provider: connection?.provider || null,
      label: connection?.provider === 'nextcloud' ? 'Nextcloud' : 'Groupware',
      calendar: !!(await davCredentials('caldav', connection)),
      contacts: !!(await davCredentials('carddav', connection)),
      features: {
        trash: connection?.provider === 'nextcloud',
        sharing: connection?.provider === 'nextcloud',
        publishing: connection?.provider === 'nextcloud',
      },
      live: false,
      collections: await db()
        .prepare('SELECT id,kind,name,synced_at FROM dav_collections ORDER BY kind,name')
        .all(),
      objects: (await db().prepare('SELECT count(*) AS n FROM dav_objects').one<{ n: number }>()).n,
    },
    embeddings: {
      enabled: embedding.enabled,
      model: embedding.model,
      key: (await embeddingIndex(embedding)).key,
      dimensions: embedding.dimensions,
      ...embeddingRuntime,
      status: embeddingQueue.running
        ? 'working'
        : embeddingRuntime.status === 'working'
          ? 'ready'
          : embeddingRuntime.status,
      queue: embeddingQueue,
    },
    classification: {
      enabled: classifier.enabled,
      model: classifier.model,
      ...(await classificationStatus()),
    },
    runs: await syncRunHistory(),
    mcp: { url: `${publicUrl}/mcp`, authentication: 'OAuth 2.0 + PKCE or Bearer token', readOnly: false },
    schedules: {
      mail: 'IMAP IDLE + reconciliation every 5 minutes',
      groupware: groupwareScheduleLabel(preferences.syncIntervalMinutes),
      embeddings: 'Every minute',
    },
    serverTime: new Date().toISOString(),
  }
}
