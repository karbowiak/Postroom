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

export function status() {
  const embedding = embeddingSettings()
  const count = (table: string) =>
    (db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  const mailboxes = db()
    .prepare(
      `SELECT b.id,b.path,b.name,b.remote_count,b.synced_at,b.error,b.delimiter,b.selectable,b.special_use,COUNT(m.id) AS indexed,
        SUM(CASE WHEN m.id IS NOT NULL AND instr(m.flags,?)=0 THEN 1 ELSE 0 END) AS unread
        FROM mailboxes b LEFT JOIN messages m ON m.mailbox_id=b.id GROUP BY b.id ORDER BY b.path`,
    )
    .all(JSON.stringify('\\Seen')) as MailboxStatus[]
  return {
    account: { id: currentAccount()!.id, email: currentAccount()!.email },
    runtime: {
      name: process.versions.bun ? 'Bun' : 'Node.js',
      version: process.versions.bun || process.versions.node,
    },
    mail: {
      live: liveMailStatus(),
      messages: count('messages'),
      remoteMessages: (
        db().prepare('SELECT COALESCE(SUM(remote_count),0) AS n FROM mailboxes').get() as { n: number }
      ).n,
      collections: mailRoleGroups(mailboxes).map(group => ({
        ...group,
        count:
          group.role === 'drafts' || group.role === 'outbox'
            ? queueCount(group.role, group.paths)
            : group.count,
      })),
      mailboxes,
    },
    groupware: {
      preferences: groupwarePreferences(),
      configured: !!groupwareConnection(),
      provider: groupwareConnection()?.provider || null,
      label: groupwareConnection()?.provider === 'nextcloud' ? 'Nextcloud' : 'Groupware',
      calendar: !!davCredentials('caldav'),
      contacts: !!davCredentials('carddav'),
      features: {
        trash: groupwareConnection()?.provider === 'nextcloud',
        sharing: groupwareConnection()?.provider === 'nextcloud',
        publishing: groupwareConnection()?.provider === 'nextcloud',
      },
      live: false,
      collections: db()
        .prepare('SELECT id,kind,name,synced_at FROM dav_collections ORDER BY kind,name')
        .all(),
      objects: count('dav_objects'),
    },
    embeddings: {
      enabled: embedding.enabled,
      model: embedding.model,
      key: embeddingIndex(embedding).key,
      dimensions: embedding.dimensions,
      ...embeddingState(),
      queue: queueStatus(),
    },
    classification: { enabled: aiSettings().enabled, model: aiSettings().model, ...classificationStatus() },
    runs: db().prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 30').all() as SyncRun[],
    mcp: { url: `${publicUrl}/mcp`, authentication: 'OAuth 2.0 + PKCE or Bearer token', readOnly: false },
    schedules: {
      mail: 'IMAP IDLE + reconciliation every 5 minutes',
      groupware: groupwareScheduleLabel(groupwarePreferences().syncIntervalMinutes),
      embeddings: 'Every minute',
    },
    serverTime: new Date().toISOString(),
  }
}
