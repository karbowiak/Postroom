import { useQuery, useQueryCache } from '@pinia/colada'
import type { SearchTarget } from '~/types/search'
import { formatDate as date, formatDateTime as time } from '~/utils/dates'
import { workspacePath, mailFolderPath, mailMessagePath, parseWorkspacePath } from '~/utils/workspace-routes'
import { folderTree } from '~/utils/folders'
import { initialMailContext } from '~/stores/workspace'

export async function useWorkspace() {
  const route = useRoute()
  const router = useRouter()
  const toast = useToast()
  const store = useWorkspaceStore()
  const cache = useQueryCache()
  const request = useRequestFetch()
  const { data: session } = useNuxtData<any>('auth-session')
  const accountId = session.value?.user?.accountId || ''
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
  const statusQuery = useQuery({
    key: [accountId, 'status'],
    query: () => request<any>('/api/status'),
    staleTime: 1000,
  })
  const tagsQuery = useQuery({
    key: [accountId, 'tags'],
    query: () => request<any>('/api/tags'),
    staleTime: 1000,
  })
  const status = statusQuery.data
  const tagData = tagsQuery.data
  const statusError = statusQuery.error
  const refreshStatus = () => statusQuery.refetch()
  const refreshTags = () => tagsQuery.refetch()
  const ctx = store.mailContext
  const search = ref(ctx.search)
  const folder = ref(ctx.folder)
  const mode = ref(ctx.mode)
  const offset = ref(ctx.offset)
  const mailTab = ref(ctx.mailTab)
  const tagFilter = ref(ctx.tagFilter)
  const keywordFilter = ref(ctx.keywordFilter)
  const loading = ref(false)
  const loadError = ref('')
  const result = ref<any>(null)
  const message = ref<any>(null)
  const detail = ref<any>(null)
  const selected = ref<number[]>([])
  const syncPending = ref(false)
  const suggesting = ref(false)
  const start = ref(new Date().toISOString().slice(0, 10))
  const end = ref(new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10))
  const mailTabs = [
    { label: 'All', value: 'all' },
    { label: 'Unread', value: 'unread' },
    { label: 'Starred', value: 'starred' },
    { label: 'Attachments', value: 'attachments' },
    { label: 'Needs review', value: 'review' },
  ]
  const toolNames = [
    'mail_search',
    'mail_get',
    'mail_folders',
    'mail_tags',
    'calendar_list',
    'calendar_events',
    'contacts_search',
    'contacts_get',
    'index_status',
  ]
  const bundles = computed<any[]>(() => tagData.value?.tags.filter((tag: any) => tag.bundle) || [])
  const activeTag = computed(() => tagData.value?.tags.find((tag: any) => tag.id === tagFilter.value))
  const tagTargets = computed<number[]>(() =>
    selected.value.length ? selected.value : message.value ? [message.value.id] : [],
  )
  const folders = computed(() => [
    { label: 'All folders', value: '__all__' },
    ...(status.value?.mail.mailboxes || [])
      .filter((box: any) => box.selectable)
      .map((box: any) => ({ label: box.path, value: box.path })),
  ])
  const tree = computed(() => folderTree(status.value?.mail.mailboxes || []))
  const inbox = computed(() =>
    status.value?.mail.mailboxes.find((box: any) => box.path.toLowerCase() === 'inbox'),
  )
  const otherFolders = computed(
    () => status.value?.mail.mailboxes.filter((box: any) => box.path.toLowerCase() !== 'inbox') || [],
  )
  const folderChoice = computed({
    get: () => folder.value || '__all__',
    set: (value: string) => chooseFolder(value === '__all__' ? '' : value),
  })
  const activeRun = computed(() => status.value?.runs.find((run: any) => run.status === 'running'))
  const latestMail = computed(() => status.value?.runs.find((run: any) => run.source === 'mail'))
  const latestDav = computed(() => status.value?.runs.find((run: any) => run.source === 'nextcloud'))
  const allSelected = computed(
    () =>
      !!result.value?.messages?.length &&
      result.value.messages.every((row: any) => selected.value.includes(row.id)),
  )
  const title = computed(() => [...primaryNav, ...secondaryNav].find(item => item.id === view.value)?.label)
  const collectionTitle = computed(
    () =>
      activeTag.value?.name ||
      keywordFilter.value ||
      (mailTab.value === 'review'
        ? 'Needs review'
        : folder.value.toLowerCase() === 'inbox'
          ? 'Inbox'
          : folder.value || 'All mail'),
  )
  const isIncomplete = computed(
    () =>
      !!status.value &&
      (status.value.mail.messages < status.value.mail.remoteMessages ||
        status.value.mail.mailboxes.some((box: any) => box.selectable && (!box.synced_at || box.error))),
  )
  let sequence = 0
  let applying = false
  let timer: ReturnType<typeof setInterval> | undefined
  let readingPath: string | null = null
  function saveContext() {
    store.mailContext = {
      folder: folder.value,
      search: search.value,
      mode: mode.value,
      mailTab: mailTab.value,
      tagFilter: tagFilter.value,
      keywordFilter: keywordFilter.value,
      offset: offset.value,
    }
    store.watchedFolder = folder.value || 'INBOX'
  }
  async function fetchResults(): Promise<any> {
    if (view.value === 'mail') {
      return request<any>('/api/mail', {
        query: {
          query: search.value,
          folder: folder.value || undefined,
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
    if (view.value === 'contacts') {
      return request<any>('/api/contacts', {
        query: { query: search.value, offset: offset.value, limit: 50 },
      })
    }
    if (view.value === 'calendar') {
      return request<any>('/api/calendar', {
        query: {
          start: new Date(start.value).toISOString(),
          end: new Date(end.value).toISOString(),
          query: search.value,
          offset: offset.value,
          limit: 100,
        },
      })
    }
    return { total: 0 }
  }
  async function load(reset = false) {
    if (reset) offset.value = 0
    const current = ++sequence
    loading.value = true
    loadError.value = ''
    if (view.value === 'mail') saveContext()
    try {
      const response = await fetchResults()
      if (current === sequence) result.value = response
    } catch (e: any) {
      if (current === sequence) loadError.value = e.data?.message || 'Could not load results. Try again.'
    } finally {
      if (current === sequence) loading.value = false
    }
  }
  async function transition(initial = false) {
    const target = parsed.value
    const current = ++sequence
    if (!target) return
    applying = true
    selected.value = []
    loadError.value = ''
    detail.value = null
    loading.value = true
    try {
      if (target.view === 'mail') {
        const mail = target.mail!
        const restore =
          tagFilter.value && readingPath !== route.fullPath && store.bundleReturn?.path === route.fullPath
            ? store.bundleReturn
            : null
        if (restore) {
          const context = restore.context
          folder.value = context.folder
          search.value = context.search
          mode.value = context.mode
          offset.value = context.offset
          mailTab.value = context.mailTab
          tagFilter.value = context.tagFilter
          keywordFilter.value = context.keywordFilter
          store.lastMailPath = restore.listPath
        }
        if (mail.kind === 'message') {
          loading.value = true
          const entry = await request<any>(`/api/mail/${mail.id}`)
          if (current !== sequence) return
          message.value = entry
          if (initial && !restore) {
            store.lastMailPath = mailFolderPath(entry.folder)
            folder.value = entry.folder
            tagFilter.value = undefined
            keywordFilter.value = ''
            mailTab.value = 'all'
            offset.value = 0
            search.value = ''
          }
          saveContext()
          const response = await fetchResults()
          if (current === sequence) result.value = response
        } else {
          const returningToList = !!restore || (!!message.value && store.lastMailPath === route.fullPath)
          message.value = null
          if (!returningToList) {
            folder.value = mail.folder || ''
            tagFilter.value = mail.tagId
            keywordFilter.value = mail.keyword || ''
            mailTab.value = mail.kind === 'review' ? 'review' : 'all'
            offset.value = 0
            search.value = typeof route.query.q === 'string' ? route.query.q : ''
            mode.value =
              route.query.mode === 'semantic' || route.query.mode === 'hybrid' ? route.query.mode : 'keyword'
          }
          store.lastMailPath = route.fullPath
          saveContext()
          const response = await fetchResults()
          if (current === sequence) result.value = response
        }
      } else {
        message.value = null
        search.value = typeof route.query.q === 'string' ? route.query.q : ''
        offset.value = 0
        if (typeof route.query.start === 'string') start.value = route.query.start
        if (typeof route.query.end === 'string') end.value = route.query.end
        if (target.entityId && (target.view === 'calendar' || target.view === 'contacts')) {
          const entry = await request<any>(`/api/${target.view}/${encodeURIComponent(target.entityId)}`)
          if (current === sequence) detail.value = entry
        }
        if (current === sequence) {
          const response = await fetchResults()
          if (current === sequence) result.value = response
        }
      }
    } catch (e: any) {
      if (current === sequence) {
        message.value = null
        loadError.value = e.data?.message || 'This item could not be loaded.'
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
    const path = mailMessagePath(id)
    if (route.fullPath === path) return router.push(path)
    readingPath = path
    try {
      return await router.push(path)
    } finally {
      if (readingPath === path) readingPath = null
    }
  }
  function closeMessage() {
    return router.push(store.lastMailPath || mailFolderPath(folder.value))
  }
  function chooseFolder(path: string) {
    return router.push(mailFolderPath(path))
  }
  async function chooseBundle(id?: number) {
    if (tagFilter.value && (!id || id === tagFilter.value)) {
      const previous = store.bundleReturn ?? {
        path: '/mail/inbox',
        listPath: '/mail/inbox',
        context: initialMailContext(),
      }
      store.bundleReturn = previous
      // A message can appear in both views with the same URL but a different list.
      if (route.fullPath === previous.path) return transition()
      return router.push(previous.path)
    }
    if (id && !tagFilter.value) {
      saveContext()
      store.bundleReturn = {
        path: route.fullPath,
        listPath: store.lastMailPath,
        context: { ...store.mailContext },
      }
    }
    return router.push(id ? `/mail/bundle/${id}` : '/mail/all')
  }
  function chooseKeyword(keyword: string) {
    return router.push(`/mail/keyword/${encodeURIComponent(keyword)}`)
  }
  function showReview() {
    return router.push('/mail/review')
  }
  function toggle(id: number) {
    selected.value = selected.value.includes(id)
      ? selected.value.filter(value => value !== id)
      : [...selected.value, id]
  }
  function toggleAll() {
    selected.value = allSelected.value ? [] : result.value?.messages?.map((row: any) => row.id) || []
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
    if (view.value !== 'mail' || loading.value) return
    const current = sequence
    const entry = message.value
    if (entry) {
      const fresh = await request<any>(`/api/mail/${entry.id}`)
      if (message.value?.id === entry.id) {
        message.value = {
          ...message.value,
          tags: fresh.tags,
          history: fresh.history,
          serverKeywords: fresh.serverKeywords,
          flags: fresh.flags,
        }
      }
    }
    const rows = await fetchResults()
    if (current === sequence) result.value = rows
  }
  async function reviewTag(tagId: number, action: 'accept' | 'reject' | 'remove') {
    try {
      await $fetch('/api/mail/tags', {
        method: 'POST',
        body: { messageIds: [message.value.id], tagId, action },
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
      toast.add({ title: `${response.queued} messages queued for AI tags` })
      await refreshTags()
    } catch (e: any) {
      toast.add({ title: e.data?.message || 'Could not queue classification', color: 'error' })
    } finally {
      suggesting.value = false
    }
  }
  async function navigateSearch(target: SearchTarget) {
    if (target.view === 'mail' && target.id) {
      folder.value = target.folder || 'INBOX'
      tagFilter.value = undefined
      keywordFilter.value = ''
      mailTab.value = 'all'
      saveContext()
      store.lastMailPath = mailFolderPath(target.folder || 'INBOX')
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
    await router.push({ path: target.view === 'mail' ? '/mail/all' : workspacePath(target.view), query })
  }
  async function readMore() {
    if (!message.value?.nextOffset) return
    const entry = message.value
    const next: any = await request(`/api/mail/${entry.id}`, { query: { offset: entry.nextOffset } })
    if (message.value?.id === entry.id) message.value = { ...next, text: entry.text + next.text }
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
  async function retry() {
    await $fetch('/api/queue/retry', { method: 'POST' })
    await refreshStatus()
    toast.add({ title: 'Failed embedding jobs queued again' })
  }
  async function logout() {
    await $fetch('/api/auth/logout', { method: 'POST' })
    for (const entry of cache.getEntries({ key: [accountId] })) {
      cache.cancel(entry)
      cache.remove(entry)
    }
    store.reset()
    clearNuxtData()
    if (import.meta.client) window.location.assign('/login')
    else await navigateTo('/login')
  }
  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(status.value.mcp.url)
      toast.add({ title: 'MCP URL copied' })
    } catch {
      toast.add({ title: 'Copy the URL from the field below', color: 'warning' })
    }
  }
  function page(next: boolean) {
    offset.value = next
      ? result.value.nextOffset
      : Math.max(0, offset.value - (view.value === 'calendar' ? 100 : 50))
    void load()
  }
  function initials(value: string) {
    return value
      .replace(/<.*>/g, '')
      .replaceAll('"', '')
      .split(/[\s@]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(x => x[0])
      .join('')
      .toUpperCase()
  }
  function avatarHue(value: string) {
    let hash = 0
    for (const char of value.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) % 360
    return { '--avatar-h': hash }
  }
  function folderLook(path: string) {
    const entries: [RegExp, string, string][] = [
      [/sent/i, 'i-lucide-send', 'sky'],
      [/draft/i, 'i-lucide-file-pen', 'amber'],
      [/trash|deleted|bin/i, 'i-lucide-trash-2', 'rose'],
      [/spam|junk/i, 'i-lucide-shield-alert', 'rose'],
      [/archive/i, 'i-lucide-archive', 'violet'],
    ]
    const match = entries.find(([pattern]) => pattern.test(path))
    return match ? { icon: match[1], tone: match[2] } : { icon: 'i-lucide-folder', tone: 'neutral' }
  }
  function preview(value: string) {
    return value
      .replace(/[\p{Cf}\u034f]/gu, '')
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }
  watch(
    () => route.fullPath,
    () => void transition(),
  )
  watch(mailTab, () => {
    if (!applying && view.value === 'mail') void load(true)
  })
  const live = useLiveUpdates(accountId, topics => {
    void refreshStatus()
    if (['tags', 'classification', 'mail', 'resync', 'settings'].some(topic => topics.has(topic))) {
      void refreshTags()
    }
    if (
      view.value === 'mail' &&
      ['mail', 'tags', 'classification', 'resync'].some(topic => topics.has(topic))
    ) {
      void refreshAnnotations().catch(() => {})
    }
  })
  const mailLiveHealthy = computed(() => status.value?.mail.live.idling && live.socketState === 'live')
  const mailLiveLabel = computed(() =>
    mailLiveHealthy.value
      ? 'Mail live'
      : live.socketState === 'reconnecting'
        ? 'Mail updates reconnecting'
        : status.value?.mail.live.state === 'polling'
          ? 'Mail polling'
          : status.value?.mail.live.connected
            ? 'Mail connected'
            : `Mail ${status.value?.mail.live.state || 'connecting'}`,
  )
  const mailLiveTitle = computed(
    () =>
      `IMAP: ${status.value?.mail.live.state || 'connecting'} · Browser updates: ${live.socketState}. Inbox and viewed folders listen for changes; all folders reconcile every five minutes.`,
  )
  onMounted(() => {
    timer = setInterval(() => {
      if (live.socketState !== 'live') {
        void refreshStatus()
        void refreshTags()
        if (view.value === 'mail') void refreshAnnotations().catch(() => {})
      }
    }, 30_000)
  })
  onBeforeUnmount(() => clearInterval(timer))
  const { data: initial, error: initialError } = await useAsyncData(
    `workspace:${accountId}:${route.fullPath}`,
    async () => {
      await transition(true)
      return { result: result.value, message: message.value, detail: detail.value }
    },
  )
  if (initial.value) {
    result.value = initial.value.result
    message.value = initial.value.message
    detail.value = initial.value.detail
  }
  if (initialError.value) loadError.value = 'Could not load this page. Refresh to retry.'
  return {
    route,
    router,
    view,
    primaryNav,
    secondaryNav,
    status,
    refreshStatus,
    statusError,
    tagData,
    refreshTags,
    search,
    folder,
    mode,
    offset,
    mailTab,
    tagFilter,
    keywordFilter,
    mailTabs,
    loading,
    loadError,
    result,
    message,
    detail,
    selected,
    start,
    end,
    syncPending,
    toolNames,
    bundles,
    activeTag,
    tagTargets,
    suggesting,
    folders,
    tree,
    inbox,
    otherFolders,
    folderChoice,
    activeRun,
    latestMail,
    latestDav,
    allSelected,
    title,
    collectionTitle,
    isIncomplete,
    load,
    read,
    closeMessage,
    chooseFolder,
    chooseBundle,
    chooseKeyword,
    showReview,
    toggle,
    toggleAll,
    clearSearch,
    tagsChanged,
    reviewTag,
    suggestTags,
    navigateSearch,
    readMore,
    sync,
    retry,
    logout,
    copyUrl,
    page,
    initials,
    avatarHue,
    folderLook,
    preview,
    date,
    time,
    workspacePath,
    live,
    mailLiveLabel,
    mailLiveTitle,
    mailLiveHealthy,
  }
}
