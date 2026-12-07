import { useQueryCache } from '@pinia/colada'
import { useNotifications } from './useNotifications'
import { useNative } from './useNative'
import { useSessionRenewal } from './useSessionRenewal'
import { computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useWorkspaceStore } from '../stores/workspace'
import { affectedLiveQueries } from '../utils/live-queries'
import type { LiveMessage, LiveSnapshots } from '../../shared/live'
export function useLiveUpdates(accountId: string, onEvents: (topics: Set<string>) => void | Promise<void>) {
  const store = useWorkspaceStore()
  const cache = useQueryCache()
  const notifications = useNotifications(accountId)
  const native = useNative()
  const authentication = useSessionRenewal(accountId)
  let socket: WebSocket | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let refresh: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let stopped = false
  let paused = false
  let suspended = false
  let generation = 0
  let applying = false
  let lastMessage = Date.now()
  let lastFallback = 0
  let retryDelay = 1000
  let desktopNotifications: ReturnType<typeof native.listenForNotifications> | undefined
  const snapshots = new Set<string>()
  const topics = new Set<string>()
  const subscriptions = computed(() =>
    Object.entries(store.subscriptions)
      .filter(([, count]) => count > 0)
      .map(([topic]) => topic),
  )
  function subscribe() {
    if (socket?.readyState === WebSocket.OPEN && store.socketState === 'live') {
      socket.send(JSON.stringify({ type: 'subscribe', topics: subscriptions.value }))
    }
  }
  function applySnapshots(input: LiveSnapshots) {
    const mailboxes = input.status?.mail?.mailboxes
    if (mailboxes) {
      const unread = mailboxes.reduce(
        (total, mailbox) => total + (mailbox.path.toLowerCase() === 'inbox' ? mailbox.unread : 0),
        0,
      )
      void native.setUnreadCount(unread).catch(() => {})
    }
    for (const [kind, value] of [
      ['status', input.status],
      ['system-info', input.system],
      ['ai-usage', input.usage],
    ] as const) {
      if (!value) continue
      cache.cancelQueries({ key: [accountId, kind] })
      cache.setQueryData([accountId, kind], value)
      snapshots.add(kind)
    }
  }
  function presence() {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'presence',
          subscriptionId: notifications.state.value.id,
          active: document.visibilityState === 'visible' && document.hasFocus(),
          visible: document.visibilityState === 'visible',
        }),
      )
    }
  }
  function schedule(delay = 400) {
    if (
      stopped ||
      suspended ||
      document.visibilityState !== 'visible' ||
      refresh ||
      applying ||
      !topics.size
    ) {
      return
    }
    refresh = setTimeout(() => {
      refresh = undefined
      void flush()
    }, delay)
  }
  async function flush() {
    if (stopped || suspended || document.visibilityState !== 'visible' || applying) return
    applying = true
    const pending = new Set(topics)
    topics.clear()
    let failed = false
    try {
      const kinds = affectedLiveQueries(pending)
      for (const kind of snapshots) kinds.delete(kind)
      snapshots.clear()
      await Promise.all([...kinds].map(kind => cache.invalidateQueries({ key: [accountId, kind] })))
      // Colada resolves invalidation even when an active query fails to refetch.
      if (
        [...kinds].some(
          kind => cache.getEntries({ key: [accountId, kind], active: true, status: 'error' }).length,
        )
      ) {
        throw new Error('Live query refetch failed')
      }
      if (document.visibilityState === 'visible' && !suspended && !stopped) await onEvents(pending)
      else for (const topic of pending) topics.add(topic)
      retryDelay = 1000
    } catch {
      // Retry through the normal fallback or next event without a hot loop.
      topics.add('resync')
      failed = true
      retryDelay = Math.min(30000, retryDelay * 2)
    } finally {
      applying = false
    }
    // New events received during a refresh get one coalesced follow-up pass.
    if (topics.size) schedule(failed ? retryDelay : 400)
  }
  function scheduleReconnect() {
    store.socketState = 'reconnecting'
    reconnect = setTimeout(connect, Math.min(30_000, 750 * 2 ** Math.min(attempt++, 5)) + Math.random() * 400)
  }
  async function connect() {
    if (stopped || suspended) return
    const current = ++generation
    store.socketState = attempt ? 'reconnecting' : 'connecting'
    const authenticated = await authentication.refresh()
    if (current !== generation || stopped || suspended) return
    if (!authenticated) {
      scheduleReconnect()
      return
    }
    socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`)
    const connection = socket
    socket.onopen = () => {
      if (current !== generation || stopped) return
      attempt = 0
      lastMessage = Date.now()
    }
    socket.onmessage = event => {
      if (current !== generation || stopped) return
      let input: LiveMessage
      try {
        input = JSON.parse(event.data)
      } catch {
        return
      }
      if (!input || typeof input !== 'object') return
      if ((input.type === 'events' || input.type === 'resync') && input.accountId !== accountId) return
      lastMessage = Date.now()
      if (input.type === 'desktop-notifications') {
        if (input.subscriptionId === notifications.state.value.id) desktopNotifications?.check()
        return
      }
      if (input.type === 'ready') {
        store.socketState = 'live'
        socket?.send(
          JSON.stringify({
            type: 'watch',
            folder: store.watchedFolder,
            mailAccountId: store.watchedMailAccount,
          }),
        )
        presence()
        subscribe()
        topics.add('resync')
      }
      if (input.type === 'events') {
        if (!Array.isArray(input.events)) return
        applySnapshots(input)
        for (const event of input.events) {
          topics.add(event.topic)
          if (
            event.topic === 'sync' &&
            ['groupware', 'nextcloud'].includes(String(event.payload?.source)) &&
            event.payload?.state !== 'running'
          ) {
            topics.add('dav')
          }
        }
      }
      if (input.type === 'resync') {
        applySnapshots(input)
        topics.add('resync')
      }
      schedule()
    }
    socket.onerror = () => connection.close()
    socket.onclose = async event => {
      if (stopped || suspended || current !== generation) return
      if (event.code === 4401) {
        await authentication.refresh(true)
        if (!stopped && !suspended && current === generation) scheduleReconnect()
        return
      }
      scheduleReconnect()
    }
  }
  function ensureConnection() {
    if (stopped || suspended || socket?.readyState === WebSocket.CONNECTING) return false
    if (socket?.readyState === WebSocket.OPEN && Date.now() - lastMessage <= 50_000) return true
    clearTimeout(reconnect)
    ++generation
    socket?.close()
    connect()
    return false
  }
  function visibility() {
    if (stopped || paused || suspended) return
    presence()
    if (document.visibilityState !== 'visible') {
      clearTimeout(refresh)
      refresh = undefined
      return
    }
    if (ensureConnection()) void authentication.refresh()
    if (native.refreshPermissionOnFocus) void notifications.initialize()
    topics.add('resync')
    schedule(0)
  }
  function freeze() {
    suspended = true
    ++generation
    clearTimeout(reconnect)
    clearTimeout(refresh)
    refresh = undefined
    authentication.cancel()
    socket?.close()
    store.socketState = 'offline'
  }
  function resume() {
    if (stopped || paused) return
    suspended = false
    visibility()
  }
  const unwatch = watch(
    () => [store.watchedFolder, store.watchedMailAccount] as const,
    ([folder, mailAccountId]) => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'watch', folder, mailAccountId }))
      }
    },
  )
  const unwatchDevice = watch(() => notifications.state.value.id, presence)
  const unwatchSubscriptions = watch(subscriptions, subscribe)
  onMounted(() => {
    store.accountId = accountId
    connect()
    void notifications.initialize()
    desktopNotifications = native.listenForNotifications(() => ({
      id: stopped || paused || !notifications.state.value.enabled ? null : notifications.state.value.id,
      preview: notifications.state.value.preview,
    }))
    document.addEventListener('visibilitychange', visibility)
    document.addEventListener('freeze', freeze)
    document.addEventListener('resume', resume)
    window.addEventListener('pagehide', freeze)
    window.addEventListener('pageshow', resume)
    window.addEventListener('focus', presence)
    window.addEventListener('blur', presence)
    heartbeat = setInterval(() => {
      if (suspended) return
      if (document.visibilityState === 'visible' || native.refreshSessionInBackground) {
        void authentication.refresh()
      }
      // Slow recovery only while disconnected; healthy sockets never poll data APIs.
      if (
        store.socketState !== 'live' &&
        document.visibilityState === 'visible' &&
        Date.now() - lastFallback > 60000
      ) {
        lastFallback = Date.now()
        topics.add('resync')
        schedule()
      }
      if (Date.now() - lastMessage > 50_000) ensureConnection()
      else if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }))
    }, 20_000)
  })
  onBeforeUnmount(() => {
    stopped = true
    desktopNotifications?.stop()
    freeze()
    unwatch()
    unwatchDevice()
    unwatchSubscriptions()
    document.removeEventListener('visibilitychange', visibility)
    document.removeEventListener('freeze', freeze)
    document.removeEventListener('resume', resume)
    window.removeEventListener('pagehide', freeze)
    window.removeEventListener('pageshow', resume)
    window.removeEventListener('focus', presence)
    window.removeEventListener('blur', presence)
    clearInterval(heartbeat)
  })
  return {
    state: store,
    pause() {
      paused = true
      freeze()
    },
    resume() {
      paused = false
      resume()
    },
  }
}
