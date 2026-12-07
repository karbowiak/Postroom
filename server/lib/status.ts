import { db } from './db'
import { publicUrl } from './config'
import { embeddingSettings, embeddingIndex } from './embedding-config'
import { queueStatus } from './queue'
import { embeddingState } from './embeddings'
import { aiSettings, classificationStatus } from './ai'
import { liveMailStatus } from './live-mail'
import { currentAccount } from './accounts'
import {
  groupwareConnection,
  listGroupwareAccounts,
  servesCalendar,
  servesContacts,
} from './groupware-accounts'
import { accountRoleGroups, mailRoleGroups } from './mail-collections'
import { listMailAccounts } from './mail-accounts'
import { queueCount } from './mail-queue'
import { groupwarePreferences } from './groupware-preferences'
import { groupwareScheduleLabel } from '../../shared/groupware'
import { syncRunHistory } from './sync-runs'
import {
  arrivalHoldCutoff,
  heldArrivalsCte,
  heldMailboxCounts,
  visibleMailboxTotal,
  visibleMailboxUnread,
} from './mail-arrival-readiness'
export type { SyncRun } from './sync-runs'
export interface MailboxStatus {
  id: number
  mail_account_id: number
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
  const [embedding, classifier, account, preferences] = await Promise.all([
    embeddingSettings(),
    aiSettings(),
    currentAccount(),
    groupwarePreferences(),
  ])
  const groupwareAccounts = await listGroupwareAccounts()
  const provider = (await groupwareConnection(groupwareAccounts))?.provider ?? null
  const mailboxes = (await db()
    .prepare(
      `WITH ${heldArrivalsCte}
       SELECT b.id,b.mail_account_id,b.path,b.name,b.remote_count,b.synced_at,b.error,b.delimiter,b.selectable,
         b.special_use,${visibleMailboxTotal} AS indexed,${visibleMailboxUnread} AS unread
       FROM mailboxes b ${heldMailboxCounts} ORDER BY b.path`,
    )
    .all<MailboxStatus>(arrivalHoldCutoff())) as MailboxStatus[]
  const mailAccounts = await listMailAccounts()
  const perAccount = await accountRoleGroups(mailboxes)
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
              ? await queueCount(group.role, group.ids)
              : group.count,
        })),
      ),
      mailboxes,
      // Each account's own section of the sidebar: its folders and its special mailboxes.
      accounts: mailAccounts.map(item => ({
        id: item.id,
        label: item.label || item.email || item.user,
        email: item.email,
        collections: perAccount.find(entry => entry.mailAccountId === item.id)?.groups || [],
      })),
    },
    groupware: {
      preferences,
      configured: groupwareAccounts.length > 0,
      provider,
      // One account is named by its label; several are just "Groupware".
      label: groupwareAccounts.length === 1 ? groupwareAccounts[0]!.label || 'Groupware' : 'Groupware',
      accounts: groupwareAccounts.length,
      // Calendar and Contacts appear only once an account provides them.
      calendar: groupwareAccounts.some(account => servesCalendar(account.kind)),
      contacts: groupwareAccounts.some(account => servesContacts(account.kind)),
      features: {
        trash: provider === 'nextcloud',
        sharing: provider === 'nextcloud',
        publishing: provider === 'nextcloud',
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
