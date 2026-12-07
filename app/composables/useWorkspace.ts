import { useAccountId, useAccountQuery, useStatusQuery, useTagsQuery } from './useAccountQuery'
import { useQueryCache } from '@pinia/colada'
import { shallowRef } from 'vue'
import { requestErrorMessage } from '~/utils/request-error'
import { applyFlagChange, flagChange } from '~/utils/optimistic-flags'
import type { SearchTarget } from '~/types/search'
import {
  workspacePath,
  mailFolderPath,
  mailMessagePath,
  mailBundlePath,
  mailCollectionPath,
  mailQueuePath,
  mailFilesPath,
  parseWorkspacePath,
  type WorkspaceRoute,
} from '~/utils/workspace-routes'
import { mailRoleLabels, type MailCollection } from '../../shared/mail-folders'
import { folderTree } from '~/utils/folders'
import type { MailActionKind, MailActionResult, MailMoveTarget, MailSummary } from '../../shared/mail'
import { mailLocationChanged } from '../../shared/mail'
import { nextMailAfterFiling } from '~/utils/mail-reader'
import { useNative } from './useNative'
import type { GroupedMailPage, MailMessage, MailSearchResult } from '~/types/api'
import { useInboxView } from './useInboxView'
import { useInboxBundles, type InboxScope } from './useInboxBundles'
import { cardPageTotals, groupedSummary, visibleCardMessages } from '~/utils/inbox-cards'
import type { CalendarEvent } from '../../shared/calendar'
import type { ContactCard } from '~/composables/useContactEditing'

/** Cards keep the grouped page beside the visible messages that selection and the reader step through. */
export type MailListResult = MailSearchResult & { grouped?: GroupedMailPage }
export interface MailReaderSnapshot {
  id: number | null
  navigation: number
  messageIds: number[]
  context: string
}
type MailRoute = NonNullable<WorkspaceRoute['mail']>

export async function useWorkspace() {
  const route = useRoute()
  const router = useRouter()
  const toast = useToast()
  const store = useWorkspaceStore()
  const cache = useQueryCache()
  const request = useRequestFetch()
  const accountId = useAccountId()
  const parsed = computed(() => parseWorkspacePath(route.path))
  const view = computed(() => parsed.value?.view || 'mail')
  const primaryNav = [
    { id: 'mail', label: 'Mail', icon: 'i-lucide-mail' },
    { id: 'calendar', label: 'Calendar', icon: 'i-lucide-calendar-days' },
    { id: 'contacts', label: 'Contacts', icon: 'i-lucide-contact-round' },
  ]
  const secondaryNav = [
    { id: 'mcp', label: 'MCP', icon: 'i-lucide-plug' },
    { id: 'activity', label: 'Activity', icon: 'i-lucide-activity' },
    { id: 'settings', label: 'Settings', icon: 'i-lucide-settings-2' },
  ]
  const statusQuery = useStatusQuery()
  const tagsQuery = useTagsQuery()
  const status = statusQuery.data
  const tagData = tagsQuery.data
  const statusError = statusQuery.error
  const refreshStatus = () => statusQuery.refetch()
  const ctx = store.mailContext
  const search = ref(ctx.search)
  const folder = ref(ctx.folder)
  const mailAccount = ref(ctx.mailAccountId)
  const collection = ref(ctx.collection)
  const queue = computed(() => (parsed.value?.mail?.kind === 'queue' ? parsed.value.mail.queue : undefined))
  /** The Files view, the attachments of all mail, in place of the message list. */
  const filesOpen = computed(() => parsed.value?.mail?.kind === 'files')
  const mode = ref(ctx.mode)
  const offset = ref(ctx.offset)
  const mailTab = ref(ctx.mailTab)
  const tagFilter = ref(ctx.tagFilter)
  const keywordFilter = ref(ctx.keywordFilter)
  const bundleCountsQuery = useAccountQuery(
    () => ['mail-bundles', folder.value, mailAccount.value ?? 0, queue.value || collection.value || ''],
    request =>
      request<{ counts: { id: number; count: number }[] }>('/api/mail/bundles', {
        query: {
          folder: queue.value || collection.value ? undefined : folder.value || undefined,
          collection: queue.value || collection.value,
          mailAccountId: queue.value ? undefined : mailAccount.value,
        },
      }),
    { staleTime: 1000 },
  )
  const refreshTags = () => Promise.all([tagsQuery.refetch(), bundleCountsQuery.refetch()])
  const loading = ref(false)
  const loadError = ref('')
  const result = ref<MailListResult | null>(null)
  /** A live refresh with new mail that arrived during a selection, held so rows do not move under it. */
  const heldResult = shallowRef<MailListResult | null>(null)
  const inboxView = useInboxView()
  /** Cursors of the card pages before the current one; the last is the current page's cursor. */
  const cardCursors = ref<string[]>(ctx.cardCursors)
  /** The Inbox, with or without a tag filter, shows cards when the user chose them. */
  const cardsActive = computed(
    () =>
      view.value === 'mail' &&
      !queue.value &&
      !filesOpen.value &&
      !collection.value &&
      folder.value.toLowerCase() === 'inbox' &&
      !search.value &&
      !keywordFilter.value &&
      mailTab.value !== 'review' &&
      inboxView.view.value === 'cards',
  )
  function cardScope(): InboxScope {
    return {
      folder: folder.value,
      mailAccountId: mailAccount.value,
      unread: mailTab.value === 'unread' || undefined,
      flagged: mailTab.value === 'starred' || undefined,
      hasAttachments: mailTab.value === 'attachments' || undefined,
    }
  }
  const inboxBundles = useInboxBundles(cardScope, (url, options) => request(url, options))
  const message = ref<MailMessage | null>(null)
  const readerSummary = ref<MailSummary | null>(null)
  const readerError = ref('')
  const readerId = computed(() => parsed.value?.mail?.id)
  const readerMessage = computed(() => {
    if (message.value?.id === readerId.value) return message.value
    if (readerSummary.value?.id === readerId.value) return readerSummary.value
    return null
  })
  const calendarDetail = ref<CalendarEvent | null>(null)
  const contactDetail = ref<ContactCard | null>(null)
  const selected = ref<number[]>([])
  const syncPending = ref(false)
  const suggesting = ref(false)
  const mailTabs = [
    { label: 'All', value: 'all' },
    { label: 'Unread', value: 'unread' },
    { label: 'Starred', value: 'starred' },
    { label: 'Attachments', value: 'attachments' },
    { label: 'Needs review', value: 'review' },
  ]
  /** Every tag in priority order, with its count in the open mailbox, for the tag filter. */
  const filterTags = computed(() =>
    (tagData.value?.tags || []).map(tag => ({
      ...tag,
      count: bundleCountsQuery.data.value?.counts.find(count => count.id === tag.id)?.count || 0,
    })),
  )
  const activeTag = computed(() => tagData.value?.tags.find(tag => tag.id === tagFilter.value))
  const tagTargets = computed<number[]>(() =>
    selected.value.length ? selected.value : readerMessage.value ? [readerMessage.value.id] : [],
  )
  /** Several mail accounts: the sidebar shows unified mailboxes and a section per account. */
  const mailAccounts = computed(() => status.value?.mail.accounts || [])
  // Folder choices: the open account's folders (or the open message's), else every distinct path.
  const folders = computed(() => {
    const scope =
      mailAccounts.value.length > 1 ? mailAccount.value || message.value?.mailAccountId : undefined
    const paths = new Set<string>(
      (status.value?.mail.mailboxes || [])
        .filter(box => box.selectable && (!scope || box.mail_account_id === scope))
        .map(box => box.path),
    )
    return [
      { label: 'All folders', value: '__all__' },
      ...[...paths].map(path => ({ label: path, value: path })),
    ]
  })
  /** Every folder mail can move to; with several accounts, grouped by account (moves cross accounts). */
  const moveTargets = computed<MailMoveTarget[]>(() => {
    const boxes = (status.value?.mail.mailboxes || []).filter(box => box.selectable)
    if (mailAccounts.value.length < 2) return [{ label: '', folders: boxes.map(box => box.path) }]
    return mailAccounts.value.map(account => ({
      label: account.label,
      mailAccountId: account.id,
      folders: boxes.filter(box => box.mail_account_id === account.id).map(box => box.path),
    }))
  })
  const tree = computed(() => folderTree(status.value?.mail.mailboxes || []))
  const folderChoice = computed({
    get: () =>
      queue.value
        ? `queue:${queue.value}`
        : collection.value
          ? `collection:${collection.value}`
          : folder.value || '__all__',
    set: (value: string) => {
      if (value.startsWith('queue:')) return chooseQueue(value.slice(6) as 'drafts' | 'outbox')
      if (value.startsWith('collection:')) return chooseCollection(value.slice(11) as MailCollection)
      return chooseFolder(value === '__all__' ? '' : value)
    },
  })
  const folderOptions = computed(() => [
    { label: 'Inbox', value: 'INBOX' },
    { label: 'All mail', value: '__all__' },
    ...['drafts', 'outbox'].map(value => ({
      label: mailRoleLabels[value as 'drafts' | 'outbox'],
      value: `queue:${value}`,
    })),
    ...['sent', 'junk', 'trash', 'archive'].map(value => ({
      label: mailRoleLabels[value as MailCollection],
      value: `collection:${value}`,
    })),
    ...folders.value.filter(item => !['__all__', 'INBOX'].includes(item.value)),
  ])
  /** Folder links name their account only when there is more than one. */
  const accountScope = (id?: number | null) => (mailAccounts.value.length > 1 && id ? id : undefined)
  function watchMailbox(role?: string) {
    const groups = mailAccount.value
      ? mailAccounts.value.find(item => item.id === mailAccount.value)?.collections
      : status.value?.mail.collections
    store.watchedFolder = (role ? groups?.find(group => group.role === role)?.path : folder.value) || 'INBOX'
    store.watchedMailAccount = role || folder.value ? mailAccount.value : undefined
  }
  watch(
    [view, folder, mailAccount, collection, queue, () => status.value?.mail.collections],
    () => {
      if (view.value === 'mail') watchMailbox(queue.value || collection.value)
    },
    { immediate: true },
  )
  const allSelected = computed(
    () =>
      !!result.value?.messages?.length && result.value.messages.every(row => selected.value.includes(row.id)),
  )
  const title = computed(() => [...primaryNav, ...secondaryNav].find(item => item.id === view.value)?.label)
  const mailboxTitle = computed(
    () =>
      (filesOpen.value ? 'Files' : null) ||
      (queue.value ? mailRoleLabels[queue.value] : null) ||
      keywordFilter.value ||
      (mailTab.value === 'review'
        ? 'Needs review'
        : folder.value.toLowerCase() === 'inbox'
          ? 'Inbox'
          : collection.value
            ? mailRoleLabels[collection.value]
            : folder.value || 'All mail'),
  )
  const mailAccountLabel = computed(
    () =>
      mailAccounts.value.find(item => item.id === mailAccount.value && !queue.value && !filesOpen.value)
        ?.label,
  )
  const collectionTitle = computed(() =>
    [mailboxTitle.value, mailAccountLabel.value, activeTag.value?.name].filter(Boolean).join(' · '),
  )
  const isIncomplete = computed(
    () =>
      !!status.value &&
      (status.value.mail.messages < status.value.mail.remoteMessages ||
        status.value.mail.mailboxes.some(box => box.selectable && (!box.synced_at || box.error))),
  )
  let sequence = 0
  let navigation = 0
  let applying = false
  let readingPath: string | null = null
  let readerLoad: AbortController | undefined
  onBeforeUnmount(() => readerLoad?.abort())
  function saveContext() {
    if (queue.value) return
    store.mailContext = {
      folder: folder.value,
      mailAccountId: mailAccount.value,
      collection: collection.value,
      search: search.value,
      mode: mode.value,
      mailTab: mailTab.value,
      tagFilter: tagFilter.value,
      keywordFilter: keywordFilter.value,
      offset: offset.value,
      cardCursors: cardCursors.value,
    }
    watchMailbox(collection.value)
  }
  function cardMessages(page: GroupedMailPage) {
    const members = (day: string, tagId: number) => inboxBundles.expansion(day, tagId)?.messages
    return visibleCardMessages(page, members).map(row => groupedSummary(row, folder.value))
  }
  function cardResult(page: GroupedMailPage): MailListResult {
    return {
      messages: cardMessages(page),
      total: cardPageTotals(page).total,
      nextOffset: null,
      mode: 'recent',
      warnings: [],
      coverage: { indexedMessages: 0, remoteMessages: 0, complete: true },
      grouped: page,
    }
  }
  async function fetchCards() {
    const page = await request<GroupedMailPage>('/api/mail/grouped', {
      query: { ...cardScope(), tagId: tagFilter.value, cursor: cardCursors.value.at(-1) },
    })
    return cardResult(page)
  }
  /** Keep the visible messages in step with the open bundles. */
  watch(
    () => [...inboxBundles.open.value.values()].map(entry => entry.messages),
    () => {
      const page = result.value?.grouped
      if (page) result.value = cardResult(page)
    },
  )
  async function fetchResults(): Promise<MailListResult> {
    if (cardsActive.value) return await fetchCards()
    if (view.value === 'mail' && !queue.value) {
      return request('/api/mail', {
        query: {
          query: search.value,
          folder: folder.value || undefined,
          mailAccountId: mailAccount.value,
          collection: collection.value,
          mode: mode.value,
          unread: mailTab.value === 'unread' ? true : undefined,
          flagged: mailTab.value === 'starred' ? true : undefined,
          hasAttachments: mailTab.value === 'attachments' ? true : undefined,
          review: mailTab.value === 'review' ? true : undefined,
          tagId: tagFilter.value,
          serverKeyword: keywordFilter.value || undefined,
          offset: offset.value,
          limit: 50,
        },
      })
    }
    return {
      messages: [],
      total: 0,
      nextOffset: null,
      mode: 'recent',
      warnings: [],
      coverage: { indexedMessages: 0, remoteMessages: 0, complete: false },
    }
  }
  async function load(reset = false) {
    if (reset) {
      offset.value = 0
      cardCursors.value = []
      inboxBundles.reset()
    }
    const current = ++sequence
    heldResult.value = null
    loading.value = true
    loadError.value = ''
    if (view.value === 'mail') saveContext()
    try {
      const response = await fetchResults()
      if (current === sequence) result.value = response
    } catch (e) {
      if (current === sequence) loadError.value = requestErrorMessage(e, 'Could not load results. Try again.')
    } finally {
      if (current === sequence) loading.value = false
    }
  }
  function restoreBundleContext(mail: MailRoute) {
    const restore =
      tagFilter.value &&
      !mail.tagId &&
      readingPath !== route.fullPath &&
      store.bundleReturn?.path === route.fullPath
        ? store.bundleReturn
        : null
    if (restore) {
      const context = restore.context
      folder.value = context.folder
      mailAccount.value = context.mailAccountId
      collection.value = context.collection
      search.value = context.search
      mode.value = context.mode
      offset.value = context.offset
      mailTab.value = context.mailTab
      tagFilter.value = context.tagFilter
      keywordFilter.value = context.keywordFilter
      cardCursors.value = context.cardCursors
      store.lastMailPath = restore.listPath
    }
    return !!restore
  }
  async function refreshMailList(current: number) {
    const response = await fetchResults()
    if (current === sequence) result.value = response
  }
  async function openMessageRoute(mail: MailRoute, current: number, initial: boolean, restored: boolean) {
    message.value = null
    tagFilter.value = mail.tagId
    if (!initial && !restored) store.lastMailPath = mailBundlePath(mail.tagId, store.lastMailPath)
    readerSummary.value = result.value?.messages.find(row => row.id === mail.id) ?? null
    const controller = new AbortController()
    readerLoad = controller
    const entry = await request<MailMessage>(`/api/mail/${mail.id}`, { signal: controller.signal }).catch(
      error => {
        if (!controller.signal.aborted) {
          readerError.value = requestErrorMessage(error, 'This message could not be loaded.')
        }
        return null
      },
    )
    if (controller.signal.aborted || !entry) return
    message.value = entry
    if (initial && !restored) {
      mailAccount.value = accountScope(entry.mailAccountId)
      store.lastMailPath = mailBundlePath(mail.tagId, mailFolderPath(entry.folder, mailAccount.value))
      folder.value = entry.folder
      collection.value = undefined
      keywordFilter.value = ''
      mailTab.value = 'all'
      offset.value = 0
      cardCursors.value = []
      search.value = ''
    }
    if (current === sequence) {
      saveContext()
      await refreshMailList(current)
    }
  }
  async function openListRoute(mail: MailRoute, current: number, initial: boolean, restored: boolean) {
    const returningToList =
      restored ||
      (!!message.value && store.lastMailPath === route.fullPath) ||
      (!initial &&
        mailBundlePath(undefined, store.lastMailPath) === mailBundlePath(undefined, route.fullPath))
    const changedBundle = tagFilter.value !== mail.tagId
    message.value = null
    if (!returningToList) {
      folder.value = mail.folder || ''
      mailAccount.value = mail.mailAccountId
      collection.value = mail.collection
      keywordFilter.value = mail.keyword || ''
      mailTab.value = mail.kind === 'review' ? 'review' : 'all'
      offset.value = 0
      cardCursors.value = []
      inboxBundles.reset()
      search.value = typeof route.query.q === 'string' ? route.query.q : ''
      mode.value =
        route.query.mode === 'semantic' || route.query.mode === 'hybrid' ? route.query.mode : 'keyword'
    }
    tagFilter.value = mail.tagId
    if (changedBundle && !restored) {
      offset.value = 0
      cardCursors.value = []
    }
    store.lastMailPath = route.fullPath
    saveContext()
    await refreshMailList(current)
  }
  async function openMailRoute(mail: MailRoute, current: number, initial: boolean) {
    const restored = restoreBundleContext(mail)
    if (mail.kind === 'files') {
      message.value = null
      result.value = null
      return
    }
    if (mail.kind === 'queue') {
      tagFilter.value = mail.tagId
      message.value = null
      result.value = null
      mailAccount.value = undefined
      watchMailbox(mail.queue)
      return
    }
    if (mail.kind === 'message') await openMessageRoute(mail, current, initial, restored)
    else await openListRoute(mail, current, initial, restored)
  }
  async function transition(initial = false) {
    navigation++
    readerLoad?.abort()
    readerSummary.value = null
    readerError.value = ''
    const target = parsed.value
    const current = ++sequence
    if (!target) return
    applying = true
    selected.value = []
    loadError.value = ''
    calendarDetail.value = null
    contactDetail.value = null
    loading.value = true
    try {
      if (target.view === 'mail') {
        await openMailRoute(target.mail!, current, initial)
      } else {
        message.value = null
        search.value = typeof route.query.q === 'string' ? route.query.q : ''
        offset.value = 0
        if (target.entityId && target.view === 'calendar') {
          const entry = await request<CalendarEvent>(`/api/calendar/${encodeURIComponent(target.entityId)}`)
          if (current === sequence) calendarDetail.value = entry
        } else if (target.entityId && target.view === 'contacts') {
          const entry = await request<ContactCard>(`/api/contacts/${encodeURIComponent(target.entityId)}`)
          if (current === sequence) contactDetail.value = entry
        }
      }
    } catch (e) {
      if (current === sequence) {
        message.value = null
        loadError.value = requestErrorMessage(e, 'This item could not be loaded.')
      }
    } finally {
      if (current === sequence) {
        applying = false
        loading.value = false
      }
    }
  }
  async function read(id: number) {
    saveContext()
    const path = mailBundlePath(tagFilter.value, mailMessagePath(id))
    if (route.fullPath === path) return router.push(path)
    readingPath = path
    try {
      return await router.push(path)
    } finally {
      if (readingPath === path) readingPath = null
    }
  }
  function closeMessage() {
    return router.push(listPath())
  }
  function listPath() {
    return store.lastMailPath || mailFolderPath(folder.value, mailAccount.value)
  }
  /** A folder, within one account when there are several; the Inbox without one is the unified Inbox. */
  function chooseFolder(path: string, mailAccountId?: number) {
    store.bundleReturn = null
    return router.push(mailBundlePath(tagFilter.value, mailFolderPath(path, accountScope(mailAccountId))))
  }
  function chooseCollection(role: MailCollection, mailAccountId?: number) {
    store.bundleReturn = null
    return router.push(mailBundlePath(tagFilter.value, mailCollectionPath(role, accountScope(mailAccountId))))
  }
  function chooseFiles() {
    store.bundleReturn = null
    return router.push(mailFilesPath)
  }
  function chooseQueue(value: 'drafts' | 'outbox') {
    store.bundleReturn = null
    return router.push(mailBundlePath(tagFilter.value, mailQueuePath(value)))
  }
  async function chooseBundle(id?: number) {
    if (tagFilter.value && (!id || id === tagFilter.value)) {
      return router.push(store.bundleReturn?.path || mailBundlePath(undefined, route.fullPath))
    }
    if (id && !tagFilter.value) {
      saveContext()
      store.bundleReturn = {
        path: route.fullPath,
        listPath: store.lastMailPath,
        context: { ...store.mailContext },
      }
    }
    const path = queue.value ? mailQueuePath(queue.value) : store.lastMailPath
    return router.push(mailBundlePath(id, path))
  }
  function chooseKeyword(keyword: string) {
    return router.push(`/mail/keyword/${encodeURIComponent(keyword)}`)
  }
  function showReview() {
    return router.push('/mail/review')
  }
  function toggleAll() {
    selected.value = allSelected.value ? [] : result.value?.messages.map(row => row.id) || []
  }
  function clearSearch() {
    search.value = ''
    void router.replace({ path: route.path, query: { ...route.query, q: undefined } })
    void load(true)
  }
  async function tagsChanged() {
    await refreshTags()
    await refreshAnnotations()
  }
  async function refreshAnnotations() {
    if (view.value !== 'mail' || loading.value || queue.value) return
    const current = sequence
    const entry = message.value
    if (entry) {
      const fresh = await request(`/api/mail/${entry.id}`)
      if (current === sequence && message.value?.id === entry.id) {
        message.value = {
          ...message.value,
          tags: fresh.tags,
          history: fresh.history,
          serverKeywords: fresh.serverKeywords,
          flags: fresh.flags,
          folder: fresh.folder,
        }
      }
    }
    const rows = await fetchResults()
    if (current !== sequence) return
    if (selected.value.length && arrivedCount(result.value, rows)) {
      heldResult.value = rows
      return
    }
    heldResult.value = null
    await applyRefresh(rows)
  }
  /** Shows the held refresh; the selection keeps the messages that are still listed. */
  async function showHeldMessages() {
    const rows = heldResult.value
    if (!rows) return
    heldResult.value = null
    const listed = new Set(rows.messages.map(row => row.id))
    selected.value = selected.value.filter(id => listed.has(id))
    await applyRefresh(rows)
  }
  async function applyRefresh(rows: MailListResult) {
    result.value = rows
    const page = rows.grouped
    if (page) {
      const present = (day: string, tagId: number) =>
        page.days.some(
          entry => entry.day === day && entry.rows.some(row => row.kind === 'bundle' && row.tag.id === tagId),
        )
      await inboxBundles.refresh(present)
    }
  }
  function readerContext() {
    return JSON.stringify([
      folder.value,
      mailAccount.value,
      collection.value,
      search.value,
      mode.value,
      mailTab.value,
      tagFilter.value,
      keywordFilter.value,
      offset.value,
      cardCursors.value.at(-1),
    ])
  }
  function captureReader(): MailReaderSnapshot {
    return {
      id: readerMessage.value?.id ?? null,
      navigation,
      messageIds: result.value?.messages?.map((row: { id: number }) => row.id) || [],
      context: readerContext(),
    }
  }
  /**
   * Shows a read or star change at once on every copy of the messages; the server result then
   * reconciles it. Returns a function that undoes it when the server refuses the change.
   */
  function showFlagChange(action: MailActionKind, ids: number[]) {
    const change = flagChange(action)
    if (!change) return () => {}
    const cards = [
      ...(result.value?.grouped?.days.flatMap(day =>
        day.rows.flatMap(row => (row.kind === 'message' ? [row.message] : [])),
      ) ?? []),
      ...[...inboxBundles.open.value.values()].flatMap(expansion => expansion.messages),
    ]
    const rows = [
      ...(result.value?.messages ?? []),
      ...[message.value, readerSummary.value].filter(row => !!row),
    ]
    return applyFlagChange(change, ids, rows, cards)
  }
  async function reconcileMailAction(outcome: Pick<MailActionResult, 'changes'>, reader: MailReaderSnapshot) {
    const completed = new Set(outcome.changes.map(change => change.id))
    selected.value = selected.value.filter(id => !completed.has(id))
    const moved = new Set(outcome.changes.filter(mailLocationChanged).map(change => change.id))
    if (reader.id !== null && moved.has(reader.id) && isCurrentReader(reader)) {
      await advanceFiledReader(reader, reader.id, moved)
    } else {
      await refreshAnnotations()
    }
    await Promise.all([refreshStatus(), refreshTags()])
  }
  function isCurrentReader(reader: MailReaderSnapshot) {
    return (
      reader.navigation === navigation && readerId.value === reader.id && reader.context === readerContext()
    )
  }
  async function advanceFiledReader(reader: MailReaderSnapshot, id: number, moved: ReadonlySet<number>) {
    readerLoad?.abort()
    readerSummary.value = readerMessage.value
    message.value = null
    try {
      let rows = await fetchResults()
      if (!isCurrentReader(reader)) return
      const previousPage = !rows.messages.length && rows.total > 0 && offset.value > 0
      if (previousPage) {
        offset.value = Math.min(offset.value - 50, Math.floor((rows.total - 1) / 50) * 50)
        reader = { ...reader, context: readerContext() }
        rows = await fetchResults()
      }
      if (!isCurrentReader(reader)) return
      result.value = rows
      const next = nextMailAfterFiling(
        { id, messageIds: reader.messageIds },
        rows.messages.map(row => row.id),
        moved,
        previousPage,
      )
      // Replace the filed message so Back cannot immediately reopen it.
      await router.replace(
        next === undefined ? listPath() : mailBundlePath(tagFilter.value, mailMessagePath(next)),
      )
    } catch (error) {
      if (isCurrentReader(reader)) await router.replace(listPath())
      throw error
    }
  }
  async function reviewTag(tagId: number, action: 'apply' | 'accept' | 'reject' | 'remove') {
    if (!readerMessage.value) return
    try {
      await $fetch('/api/mail/tags', {
        method: 'POST',
        body: { messageIds: [readerMessage.value.id], tagId, action },
      })
      await tagsChanged()
    } catch {
      toast.add({ title: 'Could not update this tag', color: 'error' })
    }
  }
  async function suggestTags(messageIds = tagTargets.value) {
    suggesting.value = true
    try {
      const response = await $fetch('/api/ai/queue', { method: 'POST', body: { messageIds } })
      toast.add({
        title: response.queued ? `${response.queued} messages queued for AI tags` : 'No new messages queued',
        description: response.skipped ? `${response.skipped} junk messages skipped.` : undefined,
      })
      await refreshTags()
    } catch (e) {
      toast.add({ title: requestErrorMessage(e, 'Could not queue classification'), color: 'error' })
    } finally {
      suggesting.value = false
    }
  }
  async function navigateSearch(target: SearchTarget) {
    if (target.view === 'mail' && target.id) {
      folder.value = target.folder || 'INBOX'
      mailAccount.value = accountScope(target.mailAccountId)
      collection.value = undefined
      tagFilter.value = undefined
      keywordFilter.value = ''
      mailTab.value = 'all'
      saveContext()
      store.lastMailPath = mailFolderPath(target.folder || 'INBOX', mailAccount.value)
      await router.push(mailMessagePath(Number(target.id)))
      return
    }
    if (target.view === 'contacts' && target.id) {
      await router.push(`/contacts/${target.id}`)
      return
    }
    if (target.view === 'calendar' && target.id) {
      await router.push(`/calendar/${encodeURIComponent(String(target.id))}`)
      return
    }
    const query: Record<string, string> = {}
    if (target.query) query.q = target.query
    if (target.mode) query.mode = target.mode
    if (target.view === 'calendar' && target.date) {
      query.start = target.date.slice(0, 10)
      query.end = new Date(new Date(query.start).getTime() + 2 * 86400_000).toISOString().slice(0, 10)
    }
    const path =
      target.view === 'mail'
        ? mailFolderPath('', accountScope(target.mailAccountId))
        : workspacePath(target.view)
    await router.push({ path, query })
  }
  async function readMore() {
    if (!message.value?.nextOffset) return
    const entry = message.value
    const load = readerLoad
    const next = await request(`/api/mail/${entry.id}`, { query: { offset: entry.nextOffset } })
    if (!load?.signal.aborted && readerLoad === load && message.value?.id === entry.id) {
      message.value = { ...next, text: entry.text + next.text }
    }
  }
  async function sync() {
    syncPending.value = true
    try {
      await $fetch('/api/sync', { method: 'POST', body: { source: 'all' } })
      toast.add({ title: 'Synchronization requested' })
      await refreshStatus()
    } catch {
      toast.add({ title: 'Could not start synchronization', color: 'error' })
    } finally {
      syncPending.value = false
    }
  }
  async function logout() {
    live.pause()
    try {
      await $fetch('/api/auth/logout', { method: 'POST', timeout: 10_000, retry: 0 })
    } catch (error) {
      live.resume()
      toast.add({ title: requestErrorMessage(error, 'Could not sign out. Try again.'), color: 'error' })
      return
    }
    if (import.meta.client) {
      const native = useNative()
      await Promise.allSettled([native.clearPush(accountId), native.setUnreadCount(0)])
    }
    for (const entry of cache.getEntries({ key: [accountId] })) {
      cache.cancel(entry)
      cache.remove(entry)
    }
    store.reset()
    clearNuxtData()
    if (import.meta.client) window.location.assign('/login')
    else await navigateTo('/login')
  }
  function page(next: boolean) {
    const grouped = result.value?.grouped
    if (grouped) {
      if (next && !grouped.nextCursor) return
      cardCursors.value = next ? [...cardCursors.value, grouped.nextCursor!] : cardCursors.value.slice(0, -1)
      inboxBundles.reset()
      return void load()
    }
    if (next && result.value?.nextOffset == null) return
    offset.value = next ? result.value!.nextOffset! : Math.max(0, offset.value - 50)
    void load()
  }
  watch(
    () => route.fullPath,
    () => void transition(),
  )
  // Held mail shows as soon as the selection ends.
  watch(
    () => selected.value.length,
    count => {
      if (!count) void showHeldMessages()
    },
  )
  watch(mailTab, () => {
    if (!applying && view.value === 'mail') void load(true)
  })
  // Switching between Cards and Classic reloads the list in the new layout.
  watch(
    () => inboxView.view.value,
    () => {
      if (!applying && view.value === 'mail' && !queue.value) void load(true)
    },
  )
  const live = useLiveUpdates(accountId, async topics => {
    if (
      view.value === 'mail' &&
      ['mail', 'tags', 'classification', 'resync'].some(topic => topics.has(topic))
    ) {
      await refreshAnnotations().catch(() => {})
    }
    if (topics.has('settings')) await inboxView.refresh().catch(() => {})
  })
  const { data: initial, error: initialError } = await useAsyncData(
    `workspace:${accountId}:${route.fullPath}`,
    async () => {
      // The list layout depends on the saved Inbox view, so read it first.
      await inboxView.query.refresh()
      await transition(true)
      return {
        result: result.value,
        message: message.value,
        readerError: readerError.value,
        calendarDetail: calendarDetail.value,
        contactDetail: contactDetail.value,
      }
    },
  )
  if (initial.value) {
    result.value = initial.value.result
    message.value = initial.value.message
    readerError.value = initial.value.readerError
    calendarDetail.value = initial.value.calendarDetail
    contactDetail.value = initial.value.contactDetail
  }
  if (initialError.value) loadError.value = 'Could not load this page. Refresh to retry.'
  return {
    view,
    primaryNav,
    secondaryNav,
    status,
    refreshStatus,
    statusError,
    tagData,
    refreshTags,
    refreshAnnotations,
    captureReader,
    reconcileMailAction,
    showFlagChange,
    search,
    mode,
    folder,
    mailAccount,
    mailAccounts,
    collection,
    queue,
    filesOpen,
    offset,
    mailTab,
    tagFilter,
    keywordFilter,
    mailTabs,
    loading,
    loadError,
    result,
    message,
    readerId,
    readerMessage,
    readerError,
    calendarDetail,
    contactDetail,
    selected,
    heldMessages: computed(() => arrivedCount(result.value, heldResult.value)),
    showHeldMessages,
    syncPending,
    filterTags,
    inboxView,
    cardsActive,
    inboxBundles,
    cardCursors,
    tagTargets,
    suggesting,
    folders,
    moveTargets,
    tree,
    folderChoice,
    folderOptions,
    allSelected,
    title,
    collectionTitle,
    isIncomplete,
    load,
    read,
    closeMessage,
    chooseFolder,
    chooseCollection,
    chooseQueue,
    chooseFiles,
    chooseBundle,
    chooseKeyword,
    showReview,
    toggleAll,
    clearSearch,
    tagsChanged,
    reviewTag,
    suggestTags,
    navigateSearch,
    readMore,
    sync,
    logout,
    page,
    workspacePath,
  }
}

/** How many messages in `next` are not in `current`. */
export function arrivedCount(
  current: { messages: { id: number }[] } | null,
  next: { messages: { id: number }[] } | null,
) {
  if (!current || !next) return 0
  const known = new Set(current.messages.map(row => row.id))
  return next.messages.filter(row => !known.has(row.id)).length
}
