import { useQueryCache } from '@pinia/colada'
import { useNotifications } from './useNotifications'
import { useSessionRenewal } from './useSessionRenewal'
// Cached queries each live topic can make stale. Status follows every event; embedding progress touches nothing else.
const affected: Record<string, string[]> = {
  mail: ['tags', 'mail-bundles', 'mail-queue', 'mail-queue-item'],
  tags: ['tags', 'mail-bundles'],
  classification: ['tags', 'mail-bundles'],
  dav: [
    'groupware-preferences',
    'calendar-month',
    'contacts-directory',
    'contacts-books',
    'contacts-card',
    'calendar-list',
    'calendar-upcoming',
  ],
  settings: [
    'groupware-preferences',
    'contacts-books',
    'tags',
    'mail-bundles',
    'calendar-month',
    'contacts-directory',
    'contacts-card',
    'appearance',
    'calendar-list',
    'calendar-upcoming',
  ],
  resync: [
    'groupware-preferences',
    'contacts-books',
    'tags',
    'mail-bundles',
    'calendar-month',
    'contacts-directory',
    'contacts-card',
    'mail-queue',
    'mail-queue-item',
    'calendar-list',
    'calendar-upcoming',
  ],
}
export function useLiveUpdates(accountId: string, onEvents: (topics: Set<string>) => void | Promise<void>) {
  const store = useWorkspaceStore()
  const cache = useQueryCache()
  const notifications = useNotifications(accountId)
  const authentication = useSessionRenewal(accountId)
  let socket: WebSocket | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let refresh: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let stopped = false
  let suspended = false
  let generation = 0
  let applying = false
  let lastMessage = Date.now()
  const topics = new Set<string>()
  function presence() {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'presence',
          subscriptionId: notifications.state.value.id,
          active: document.visibilityState === 'visible' && document.hasFocus(),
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
    try {
      const kinds = new Set(['status'])
      for (const topic of pending) for (const kind of affected[topic] || []) kinds.add(kind)
      await Promise.all([...kinds].map(kind => cache.invalidateQueries({ key: [accountId, kind] })))
      if (document.visibilityState === 'visible' && !suspended && !stopped) await onEvents(pending)
      else for (const topic of pending) topics.add(topic)
    } catch {
      // Retry through the normal fallback or next event without a hot loop.
      topics.add('resync')
    } finally {
      applying = false
    }
    // New events received during a refresh get one coalesced follow-up pass.
    if (topics.size && !topics.has('resync')) schedule()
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
      lastMessage = Date.now()
      store.lastEventAt = lastMessage
      let input: any
      try {
        input = JSON.parse(event.data)
      } catch {
        return
      }
      if (input.type === 'ready') {
        store.socketState = 'live'
        socket?.send(JSON.stringify({ type: 'watch', folder: store.watchedFolder }))
        presence()
        topics.add('resync')
      }
      if (input.type === 'events') {
        for (const event of input.events || []) {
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
    if (stopped || suspended) return
    if (
      socket?.readyState === WebSocket.CONNECTING ||
      (socket?.readyState === WebSocket.OPEN && Date.now() - lastMessage <= 50_000)
    ) {
      return
    }
    clearTimeout(reconnect)
    ++generation
    socket?.close()
    connect()
  }
  function visibility() {
    presence()
    if (document.visibilityState !== 'visible') {
      clearTimeout(refresh)
      refresh = undefined
      return
    }
    void authentication.refresh()
    ensureConnection()
    topics.add('resync')
    schedule(0)
  }
  function freeze() {
    suspended = true
    ++generation
    clearTimeout(reconnect)
    clearTimeout(refresh)
    refresh = undefined
    socket?.close()
    store.socketState = 'offline'
  }
  function resume() {
    suspended = false
    visibility()
  }
  const unwatch = watch(
    () => store.watchedFolder,
    folder => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'watch', folder }))
    },
  )
  const unwatchDevice = watch(() => notifications.state.value.id, presence)
  onMounted(() => {
    store.accountId = accountId
    connect()
    void notifications.initialize()
    document.addEventListener('visibilitychange', visibility)
    document.addEventListener('freeze', freeze)
    document.addEventListener('resume', resume)
    window.addEventListener('pagehide', freeze)
    window.addEventListener('pageshow', resume)
    window.addEventListener('focus', presence)
    window.addEventListener('blur', presence)
    heartbeat = setInterval(() => {
      if (suspended) return
      if (document.visibilityState === 'visible') void authentication.refresh()
      if (Date.now() - lastMessage > 50_000) ensureConnection()
      else if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }))
    }, 20_000)
  })
  onBeforeUnmount(() => {
    stopped = true
    unwatch()
    unwatchDevice()
    document.removeEventListener('visibilitychange', visibility)
    document.removeEventListener('freeze', freeze)
    document.removeEventListener('resume', resume)
    window.removeEventListener('pagehide', freeze)
    window.removeEventListener('pageshow', resume)
    window.removeEventListener('focus', presence)
    window.removeEventListener('blur', presence)
    clearTimeout(reconnect)
    clearTimeout(refresh)
    clearInterval(heartbeat)
    socket?.close()
  })
  return store
}
