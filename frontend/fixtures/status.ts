// Workspace status for the status bar, sidebar counts and the MCP and Activity views: an aggregate of
// the other fixture slices, as GET /api/status aggregates the backend's state.
import type { Schemas } from '../api/client'
import type { Placement } from '../api/types'
import { flattenAccounts } from '../data/accounts'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'
import { recentJobs } from './activity'
import { queueRows } from './mail'

export function workspaceStatus(store: FixtureStore): Schemas['UserStatus'] {
  const { mail, settings, calendar, contacts, mcp } = store
  const synced = Math.floor((store.now - 4 * 60_000) / 1000)
  const placements = mail.messages.flatMap(m => m.placements)
  const counts = (filter: (p: Placement) => boolean) => {
    const rows = placements.filter(filter)
    const unreadCount = rows.filter(p => !p.seen).length
    return { indexed: rows.length, remoteCount: rows.length, unread: unreadCount, visibleIndexed: rows.length, visibleUnread: unreadCount }
  }
  const mailboxes = mail.folders.map(folder => ({
    id: folder.id,
    mailAccountId: folder.accountId,
    path: folder.path,
    delimiter: folder.delimiter,
    role: folder.role,
    specialUse: folder.specialUse,
    selectable: folder.selectable,
    lastSyncedAt: synced,
    idleState: folder.path === 'INBOX' ? 'idle' as const : null,
    ...counts(p => p.accountId === folder.accountId && p.folder === folder.path),
  }))
  const visible = placements.filter(p => !['trash', 'junk'].includes(mail.folders.find(f => f.accountId === p.accountId && f.path === p.folder)?.role ?? ''))
  const davLeaves = flattenAccounts(settings.davAccounts).filter(a => a.type === 'caldav' || a.type === 'carddav')
  const services: Schemas['GroupwareServiceStatus'][] = davLeaves.map(service => ({
    id: service.id,
    kind: service.type as 'caldav' | 'carddav',
    label: service.label,
    ...(service.parentId != null ? { nextcloudAccountId: service.parentId } : {}),
    lastAttemptAt: service.lastAttemptAt ?? null,
    lastSyncedAt: service.lastSyncedAt ?? null,
    lastSyncFailed: Boolean(service.lastError),
    nextSyncAt: service.lastSyncedAt != null && service.syncIntervalSeconds != null
      ? service.lastSyncedAt + service.syncIntervalSeconds
      : null,
    refreshDue: false,
    syncIntervalSeconds: service.syncIntervalSeconds ?? 900,
  }))
  const emb = settings.embeddings
  return {
    version: '0.1.0-fixture',
    serverTime: new Date(store.now).toISOString(),
    account: { id: Number(settings.profile.id) || 1, email: settings.profile.email, name: settings.profile.name },
    mail: {
      accounts: mail.accounts.length, folders: mail.folders.length,
      indexedMessages: mail.messages.length, remoteMessages: placements.length,
      unreadMessages: placements.filter(p => !p.seen).length,
      visibleMessages: visible.length, visibleUnreadMessages: visible.filter(p => !p.seen).length,
      live: { connected: true, idling: true, state: 'idle' },
      mailAccounts: mail.accounts.map(account => ({
        id: account.id, label: account.label, email: account.email ?? '', provider: account.provider ?? 'imap',
        idleState: 'idle' as const, lastAttemptAt: synced, lastSyncedAt: synced, lastSyncFailed: false,
        ...counts(p => p.accountId === account.id),
      })),
      mailboxes,
      queues: { drafts: queueRows(store, 'drafts').length, outbox: queueRows(store, 'outbox').length },
    },
    groupware: {
      configured: davLeaves.length > 0,
      ready: davLeaves.length > 0,
      calendar: calendar.calendars.length > 0,
      contacts: contacts.books.length > 0,
      accounts: settings.davAccounts.length,
      calendars: calendar.calendars.length,
      addressBooks: contacts.books.length,
      objects: calendar.events.length + contacts.contacts.length,
      services,
      collections: [],
      preferences: {
        defaultCalendarId: settings.groupware.defaultCalendar ?? null,
        defaultAddressBookId: settings.groupware.defaultAddressBook ?? null,
        showEventMaps: settings.groupware.eventMaps,
        syncIntervalMinutes: settings.groupware.syncIntervalMinutes,
      },
    },
    embeddings: {
      enabled: emb.enabled, provider: emb.provider ?? 'none', model: emb.model, key: '', dimensions: emb.dimensions, error: null, status: 'idle',
      queue: { done: emb.enabled ? 1180 : 0, failed: 0, queued: 0, retry: 0, running: 0 },
    },
    mcp: {
      enabled: mcp.access.enabled, url: 'http://localhost:3010/mcp', transport: 'streamable_http',
      authentication: ['oauth2_pkce', 'personal_bearer_token'], personalTokenConfigured: mcp.personalToken !== null,
    },
    queue: [{ state: 'completed', count: 7 }, { state: 'retryable', count: 1 }],
    recentJobs: recentJobs(store),
  }
}

export function statusRoutes(store: FixtureStore): Routes {
  return {
    'GET /api/status': () => workspaceStatus(store),
    'GET /api/system': () => ({
      architecture: 'arm64',
      database: 'SQLite',
      databaseVersion: '3.49.0',
      platform: 'fixture',
      runtime: 'rust',
      version: '0.1.0-fixture',
      storage: {
        total: 142_000_000,
        parts: [
          { kind: 'mail' as const, bytes: 98_400_000 }, { kind: 'attachments' as const, bytes: 21_300_000 },
          { kind: 'embeddings' as const, bytes: 11_800_000 }, { kind: 'search' as const, bytes: 6_200_000 },
          { kind: 'groupware' as const, bytes: 1_900_000 }, { kind: 'other' as const, bytes: 2_400_000 },
        ],
        measuring: false,
      },
    }),
  }
}
