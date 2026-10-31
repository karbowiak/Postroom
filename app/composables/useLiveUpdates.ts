import { useQueryCache } from '@pinia/colada'
// Cached queries each live topic can make stale. Status follows every event; embedding progress touches nothing else.
const affected: Record<string, string[]> = {
  mail: ['tags'],
  tags: ['tags'],
  classification: ['tags'],
  dav: ['calendar-month', 'contacts-directory'],
  settings: ['tags', 'calendar-month', 'contacts-directory', 'appearance'],
  resync: ['tags', 'calendar-month', 'contacts-directory'],
}
export function useLiveUpdates(accountId: string, onEvents: (topics: Set<string>) => void) {
  const store = useWorkspaceStore()
  const cache = useQueryCache()
  let socket: WebSocket | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let refresh: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let stopped = false
  let lastMessage = Date.now()
  const topics = new Set<string>()
  function connect() {
    if (stopped) return
    store.socketState = attempt ? 'reconnecting' : 'connecting'
    socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`)
    socket.onopen = () => {
      attempt = 0
      lastMessage = Date.now()
    }
    socket.onmessage = event => {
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
        topics.add('resync')
      }
      if (input.type === 'events') {
        for (const event of input.events || []) {
          topics.add(event.topic)
          if (
            event.topic === 'sync' &&
            event.payload?.source === 'nextcloud' &&
            event.payload?.state !== 'running'
          ) {
            topics.add('dav')
          }
        }
      }
      if (topics.size && !refresh) {
        refresh = setTimeout(() => {
          refresh = undefined
          const pending = new Set(topics)
          topics.clear()
          const kinds = new Set(['status'])
          for (const topic of pending) for (const kind of affected[topic] || []) kinds.add(kind)
          for (const kind of kinds) void cache.invalidateQueries({ key: [accountId, kind] })
          onEvents(pending)
        }, 400)
      }
    }
    socket.onerror = () => socket?.close()
    socket.onclose = event => {
      if (stopped) return
      if (event.code === 4401) {
        store.socketState = 'offline'
        window.location.assign('/login')
        return
      }
      store.socketState = 'reconnecting'
      reconnect = setTimeout(
        connect,
        Math.min(30_000, 750 * 2 ** Math.min(attempt++, 5)) + Math.random() * 400,
      )
    }
  }
  const unwatch = watch(
    () => store.watchedFolder,
    folder => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'watch', folder }))
    },
  )
  onMounted(() => {
    store.accountId = accountId
    connect()
    heartbeat = setInterval(() => {
      if (Date.now() - lastMessage > 50_000) socket?.close()
      else if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }))
    }, 20_000)
  })
  onBeforeUnmount(() => {
    stopped = true
    unwatch()
    clearTimeout(reconnect)
    clearTimeout(refresh)
    clearInterval(heartbeat)
    socket?.close()
  })
  return store
}
