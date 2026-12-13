// Queries more than one view reads, defined once: one key and one fetcher per endpoint, so every
// consumer shares a cache entry, a request and its invalidation. Each consumer passes when it needs
// the data (`enabled`); the entry loads while any consumer has it on.
import type { Api } from '../api/client'
import type { QueryClient, QueryOptions } from './query'

/** The keys of the shared queries. Writes invalidate these (or a prefix of them). */
export const sharedKeys = {
  status: ['status'],
  folders: ['mail', 'folders'],
  accounts: ['accounts'],
  tags: ['tags'],
  /** Under ['mail', 'list'], so every mail action refreshes the count. */
  reviewCount: ['mail', 'list', 'review-count'],
  reading: ['configuration', 'mail', 'reading'],
  compose: ['configuration', 'mail', 'compose'],
  calendarConfig: ['configuration', 'calendar'],
} as const

/** Query prefixes invalidated after mail filing, read/flag, triage, or undo operations. */
export const mailActionInvalidations = [
  ['mail', 'list'], ['mail', 'folders'], ['mail', 'message'], ['mail', 'drafts'], ['tags', 'summary'], ['activity', 'mail-actions'], ['status'],
] as const

export const mailLiveInvalidations = [
  ['mail', 'list'], ['mail', 'files'], ['mail', 'message'], ['mail', 'drafts'], ['mail', 'folders'], ['tags', 'summary'], ['status'],
] as const

const always = () => true

export function createSharedQueries(api: Api, queries: QueryClient) {
  const define = <T>(key: readonly unknown[], fetcher: () => Promise<T>, defaults: QueryOptions<NoInfer<T>> = {}) =>
    (enabled: () => boolean = always, options: QueryOptions<NoInfer<T>> = {}) =>
      queries.query(() => enabled() ? key : false, fetcher, { ...defaults, ...options })
  return {
    /** GET /api/status: the status bar, Activity, MCP and Settings. */
    status: define(sharedKeys.status, () => api.get('/api/status')),
    folders: define(sharedKeys.folders, () => api.get('/api/folders')),
    /** Unified accounts tree (GET /api/accounts): mail, CalDAV, CardDAV, Nextcloud and groups. */
    accounts: define(sharedKeys.accounts, () => api.get('/api/accounts')),
    tags: define(sharedKeys.tags, () => api.get('/api/tags')),
    /** Messages with AI suggestions waiting (GET /api/messages?review=true&limit=1): Mail's Needs review and Activity's tile. */
    reviewCount: define(sharedKeys.reviewCount, () => api.get('/api/messages', { query: { review: true, limit: 1 } }).then(page => page.total)),
    /** Reading configuration (GET /api/configuration/mail/reading): the mark-read delay. */
    reading: define(sharedKeys.reading, () => api.get('/api/configuration/mail/reading')),
    /** Compose configuration (GET /api/configuration/mail/compose): Settings → Mail and Accounts. */
    compose: define(sharedKeys.compose, () => api.get('/api/configuration/mail/compose')),
    /** Calendar & contacts configuration (GET /api/configuration/calendar): defaults, sync interval, event maps. */
    calendarConfig: define(sharedKeys.calendarConfig, () => api.get('/api/configuration/calendar')),
  }
}

export type SharedQueries = ReturnType<typeof createSharedQueries>
