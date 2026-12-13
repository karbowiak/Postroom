// The Inbox's date list: grouped mail pages, open bundles and Mark all done, created once per
// workspace. The reference's useInboxBundles and useInboxTriage; its Classic Inbox is gone.
import { computed, signal } from 'nsh'
import {
  bundleKey, cardItems, cardSummary, mergeGroupedDays, visibleCardMessages,
} from '../data/mailCards'
import type { GroupedMessage, InboxBundle } from '../data/mailCards'
import { displayZone } from '../data/time'
import { isInboxRoute } from '../data/mailboxes'
import type { WorkspaceCore } from './core'
import type { MailState } from './mail'
import { createMailTriage } from './mailTriage'
import type { TriagePhase } from './mailTriage'
import { createPagedQuery } from './paged'
import { errorMessage } from '../api/errors'

export type { TriagePhase }

/** The grouped routes' filters: the list context's mailbox and tab, in the display zone. */
export type CardsScope = {
  folder: string; accountId?: number; tagId?: number; unread?: true; flagged?: true; hasAttachments?: true; timeZone: string
}

/** One open bundle and its loaded members. Expanding only reads: it never changes flags. */
export interface BundleExpansion {
  day: string
  tagId: number
  messages: GroupedMessage[]
  nextCursor: string | null
  loading: boolean
  error: string
}

/**
 * `mail` gives the list context (mailbox, tab). `active()` says when the date list replaces the
 * rows in the message list: an Inbox outside a search.
 */
export function createMailCardsState(core: WorkspaceCore, mail: MailState) {
  const { api, queries } = core

  const active = computed(() => !mail.searching() && isInboxRoute(mail.mailbox()))

  const scope = computed((): CardsScope => {
    const box = mail.mailbox()
    const tab = mail.tab()
    return {
      folder: box.folder ?? 'INBOX',
      ...(box.mailAccountId ? { accountId: box.mailAccountId } : {}),
      ...(box.tagId ? { tagId: box.tagId } : {}),
      ...(tab === 'unread' ? { unread: true as const } : tab === 'starred' ? { flagged: true as const } : tab === 'attachments' ? { hasAttachments: true as const } : {}),
      timeZone: displayZone,
    }
  })
  const scopeId = computed(() => JSON.stringify(scope()))

  // Open bundles, keyed day:tag. Notice `expansions` sits above `paged` so scope-change and refresh hooks can see it.
  const expansions = signal<Record<string, BundleExpansion>>({})
  const expansion = (day: string, tagId: number) => expansions()[bundleKey(day, tagId)]
  const patch = (key: string, change: Partial<BundleExpansion>) => {
    const current = expansions()[key]
    if (current) expansions.set({ ...expansions(), [key]: { ...current, ...change } })
  }
  async function fetchMembers(day: string, tagId: number, cursor?: string) {
    const key = bundleKey(day, tagId)
    const scoped = scopeId()
    patch(key, { loading: true, error: '' })
    try {
      const page = await api.get('/api/inbox/members', { query: { ...scope(), day, bundleTagId: tagId, ...(cursor ? { cursor } : {}) } })
      if (scoped !== scopeId()) return
      const current = expansions()[key]
      if (!current) return
      patch(key, { messages: cursor ? [...current.messages, ...page.messages] : page.messages, nextCursor: page.nextCursor ?? null, loading: false })
    } catch (error) {
      patch(key, { loading: false, error: errorMessage(error, 'Could not load this bundle. Try again.') })
    }
  }
  /** Opens or closes a bundle in place. */
  async function toggle(day: string, tagId: number) {
    const key = bundleKey(day, tagId)
    if (expansions()[key]) {
      const { [key]: _closed, ...rest } = expansions()
      expansions.set(rest)
      return
    }
    expansions.set({ ...expansions(), [key]: { day, tagId, messages: [], nextCursor: null, loading: true, error: '' } })
    await fetchMembers(day, tagId)
  }
  async function moreMembers(day: string, tagId: number) {
    const entry = expansion(day, tagId)
    if (entry?.nextCursor && !entry.loading) await fetchMembers(day, tagId, entry.nextCursor)
  }

  // The first page is a query under ['mail', 'list'], so every mail action that refreshes the list
  // refreshes the cards too. Later pages load as the list scrolls.
  const first = queries.query(
    () => active() && core.view() === 'mail' ? ['mail', 'list', 'grouped', scope()] : false,
    // Each page remembers the scope it was made for: while a new scope loads, the previous page
    // still shows (keepPrevious), and its cursor belongs to that scope.
    key => api.get('/api/inbox', { query: key[3] as CardsScope }).then(page => ({ ...page, scopeId: JSON.stringify(key[3]) })),
    { keepPrevious: true },
  )
  const paged = createPagedQuery({
    first,
    scopeId,
    rows: page => page.days,
    cursor: page => page.nextCursor,
    matchesScope: (page, id) => page.scopeId === id,
    fetchPage: (cursor: string) => api.get('/api/inbox', { query: { ...scope(), cursor } }),
    reloadOnRefresh: true,
    canLoadMore: () => active(),
    onScopeChange: () => { expansions.set({}) },
    onRefresh: () => { void refreshBundles() },
    onLoadMoreError: error => core.toasts.notify({ title: 'Could not load older mail', description: errorMessage(error, ''), tone: 'error' }),
  })
  const { loadingMore, nextCursor, loadMore } = paged
  const days = computed(() => mergeGroupedDays(paged.pages()))

  /** Reload open bundles that are still listed; close the rest. */
  async function refreshBundles() {
    const listed = new Set(days().flatMap(day => day.rows.filter(row => row.kind === 'bundle').map(row => bundleKey(day.day, (row as InboxBundle).tag.id))))
    const open = Object.entries(expansions())
    if (!open.length) return
    expansions.set(Object.fromEntries(open.filter(([key]) => listed.has(key))))
    await Promise.all(open.filter(([key]) => listed.has(key)).map(([, entry]) => fetchMembers(entry.day, entry.tagId)))
  }

  const items = computed(() => cardItems(days()))
  /** Single cards and open bundle members in display order: what selection and the reader step through. */
  const messages = computed(() => visibleCardMessages(days(), (day, tagId) => expansion(day, tagId)?.messages))
  mail.setCardsSource(() => active() ? messages().map(m => ({
    id: m.id,
    placementId: m.placementId,
    accountId: m.accountId,
    subject: m.subject,
    unread: m.unread,
    starred: m.starred,
    hasAttachments: m.hasAttachments,
  })) : null)
  /** The list header's line: "7 messages on 5 days, 3 unread". */
  const summary = () => first.loading() || (!first.data() && active()) ? 'Loading…' : cardSummary(days())

  /** Opens the message `delta` cards away from the open one, as j and k do in the classic list. */
  function step(delta: number) {
    const rows = messages()
    if (!rows.length) return -1
    const pid = mail.focusPlacementId()
    const at = pid !== null ? rows.findIndex(m => m.placementId === pid) : rows.findIndex(m => m.id === mail.focusId())
    const index = Math.min(rows.length - 1, Math.max(0, (at < 0 ? -1 : at) + delta))
    const target = rows[index]!
    mail.open(target.id, target.placementId)
    return index
  }
  /** Selects every visible card by placement ID, or none when all are selected. */
  function selectAll() {
    const ids = messages().map(m => m.placementId)
    mail.selected.set(ids.length && ids.every(id => mail.selected().includes(id)) ? [] : ids)
  }

  const triage = createMailTriage(core, scope)

  return {
    active,
    scope,
    first,
    days,
    items,
    messages,
    summary,
    nextCursor,
    loadingMore,
    loadMore,
    expansions,
    expansion,
    toggle,
    moreMembers,
    step,
    selectAll,
    triage,
  }
}

export type MailCardsState = ReturnType<typeof createMailCardsState>
