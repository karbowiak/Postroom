import type { LocationQuery } from 'vue-router'
import type { MailFilePage } from '~/types/api'
import { useAccountQuery } from './useAccountQuery'
import {
  mailFileFolders,
  mailFileKinds,
  type MailFileFolder,
  type MailFileKind,
} from '../../shared/mail-files'

export const mailFilePageSize = 50
export const mailFileOrders = ['newest', 'oldest', 'name', 'name-desc', 'largest', 'smallest'] as const
export type MailFileOrder = (typeof mailFileOrders)[number]
export type MailFileFilters = {
  q: string
  kind?: MailFileKind
  folder?: MailFileFolder
  direction?: 'received' | 'sent'
  account?: number
  person: string
  after: string
  before: string
  sort: MailFileOrder
  offset: number
}
const sorts: Record<MailFileOrder, { sort: 'date' | 'name' | 'size'; order: 'asc' | 'desc' }> = {
  newest: { sort: 'date', order: 'desc' },
  oldest: { sort: 'date', order: 'asc' },
  name: { sort: 'name', order: 'asc' },
  'name-desc': { sort: 'name', order: 'desc' },
  largest: { sort: 'size', order: 'desc' },
  smallest: { sort: 'size', order: 'asc' },
}

function text(query: LocationQuery, key: string) {
  const value = query[key]
  return typeof value === 'string' ? value : ''
}
function oneOf<T extends string>(value: string, choices: readonly T[]) {
  return (choices as readonly string[]).includes(value) ? (value as T) : undefined
}
const day = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '')

/** Filters live in the address, so a filtered list has a link and renders on the server. */
export function parseMailFileFilters(query: LocationQuery): MailFileFilters {
  const account = Number(text(query, 'account'))
  const offset = Number(text(query, 'offset'))
  return {
    q: text(query, 'q').slice(0, 200),
    kind: oneOf(text(query, 'kind'), mailFileKinds),
    folder: oneOf(text(query, 'folder'), mailFileFolders),
    direction: oneOf(text(query, 'direction'), ['received', 'sent'] as const),
    account: Number.isSafeInteger(account) && account > 0 ? account : undefined,
    person: text(query, 'person').slice(0, 200),
    after: day(text(query, 'after')),
    before: day(text(query, 'before')),
    sort: oneOf(text(query, 'sort'), mailFileOrders) || 'newest',
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset - (offset % mailFilePageSize) : 0,
  }
}
/** The address query for a set of filters; defaults stay out of it. */
export function mailFileFilterQuery(filters: MailFileFilters) {
  const query: Record<string, string> = {}
  if (filters.q.trim()) query.q = filters.q.trim()
  if (filters.kind) query.kind = filters.kind
  if (filters.folder) query.folder = filters.folder
  if (filters.direction) query.direction = filters.direction
  if (filters.account) query.account = String(filters.account)
  if (filters.person.trim()) query.person = filters.person.trim()
  if (filters.after) query.after = filters.after
  if (filters.before) query.before = filters.before
  if (filters.sort !== 'newest') query.sort = filters.sort
  if (filters.offset) query.offset = String(filters.offset)
  return query
}
function apiQuery(filters: MailFileFilters) {
  return {
    query: filters.q.trim() || undefined,
    kind: filters.kind,
    folder: filters.folder,
    direction: filters.direction,
    mailAccountId: filters.account,
    person: filters.person.trim() || undefined,
    after: filters.after || undefined,
    before: filters.before || undefined,
    ...sorts[filters.sort],
    limit: mailFilePageSize,
    offset: filters.offset,
  }
}

export function useMailFiles() {
  const route = useRoute()
  const router = useRouter()
  const filters = computed(() => parseMailFileFilters(route.query))
  const files = useAccountQuery(
    () => ['mail-files', JSON.stringify(mailFileFilterQuery(filters.value))],
    request => request<MailFilePage>('/api/files', { query: apiQuery(filters.value) }),
    { staleTime: 30_000, placeholderData: previous => previous },
  )
  /** Changes filters and starts again at the first page, unless the change is the page itself. */
  function update(patch: Partial<MailFileFilters>) {
    const next = { ...filters.value, offset: 0, ...patch }
    return router.replace({ path: route.path, query: mailFileFilterQuery(next) })
  }
  const filtered = computed(() => {
    const { sort: _sort, offset: _offset, ...rest } = mailFileFilterQuery(filters.value)
    return Object.keys(rest).length > 0
  })
  return { filters, files, update, filtered, clear: () => router.replace({ path: route.path }) }
}
