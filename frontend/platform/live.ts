// Live updates over the backend's /live WebSocket (mode "api" only), the reference's useLiveUpdates:
// events invalidate the queries their topic affects, batched over 400 ms; `resync` (sent after
// `ready` on every connection, and after a gap) refreshes everything; the open mail folder is
// watched for IDLE. Message shapes come from the contract.
import { cleanup, effect, lifecycle } from 'nsh'
import websocket from 'websocket'
import type { Schemas } from '../api/client'
import type { QueryKey } from '../state/query'
import { mailLiveInvalidations } from '../state/shared'

type ServerMessage = Schemas['LiveServerMessage']
type ClientMessage = Schemas['LiveClientMessage']

/** Query key prefixes each topic affects, mapped from the reference's live-queries.ts onto this app's keys. */
export const topicQueries: Record<string, QueryKey[]> = {
  // The contract: `mail` affects mail lists, bundles, file listings and open readers; draft and
  // Outbox changes come as `mail` too. The open message refreshes, not its render: a mail event
  // does not change a message's HTML, and a new render would reload the web's frame.
  mail: [...mailLiveInvalidations],
  // `configuration/calendar` is GET /api/configuration/calendar, whose collections a sync adds or removes.
  sync: [['calendar'], ['contacts'], ['accounts'], ['configuration', 'calendar'], ['activity', 'queue'], ['status']],
  settings: [['settings'], ['configuration'], ['tags'], ['accounts'], ['calendar'], ['contacts'], ['mcp']],
  // A sync finishing or IDLE changing state changes account health, not settings.
  connection: [['status'], ['accounts']],
  // The data export's progress and state come as `activity`; its job's state as `queue`.
  activity: [['activity'], ['mail', 'actions'], ['settings', 'export']],
  queue: [['activity'], ['status'], ['settings', 'export']],
  // Every model request records usage: the AI status panels and Activity change. Settings and the
  // provider's model catalogue don't.
  'ai-usage': [['ai', 'tagging'], ['ai', 'embeddings'], ['activity']],
  system: [['status']],
}

/** The prefixes a batch of topics affects. An unknown topic refreshes everything, as the contract says topics may grow. */
export function affectedQueries(topics: Iterable<string>): QueryKey[] {
  const keys: QueryKey[] = []
  for (const topic of topics) {
    const mapped = topicQueries[topic]
    if (!mapped) return [[]]
    keys.push(...mapped)
  }
  return keys
}

/** The socket the client talks through. `browserSocket` uses the global WebSocket; tests pass a fake. */
export interface LiveSocket {
  send(text: string): void
  close(): void
  onMessage(listener: (text: string) => void): void
  onClose(listener: (code: number) => void): void
}

export function browserSocket(url: string): LiveSocket {
  const socket = new WebSocket(url)
  const queue: string[] = []
  socket.onopen = () => { for (const text of queue.splice(0)) socket.send(text) }
  return {
    send: text => { if (socket.readyState === 1) socket.send(text); else if (socket.readyState === 0) queue.push(text) },
    close: () => socket.close(),
    onMessage: listener => { socket.onmessage = event => listener(String(event.data)) },
    onClose: listener => { socket.onclose = event => listener(event.code) },
  }
}

/**
 * The same socket over nsh's `websocket` module, for native hosts: the global WebSocket there sends
 * no session cookie, and this one takes explicit handshake headers (Cookie, Origin; NOTES.md, API
 * mode follow-ups). api/connect.ts opens it with the in-memory session cookie on native hosts.
 * `connectTo` is for tests.
 */
export function nativeSocket(url: string, headers: Record<string, string>, connectTo: typeof websocket.connect = websocket.connect): LiveSocket {
  const queue: string[] = []
  let messageListener: (text: string) => void = () => {}
  let closeListener: (code: number) => void = () => {}
  let connection: Awaited<ReturnType<typeof websocket.connect>> | null = null
  let closed = false
  const finish = (code: number) => {
    if (closed) return
    closed = true
    closeListener(code)
  }
  connectTo(url, { headers }).then(async opened => {
    connection = opened
    if (closed) { void opened.close().catch(() => {}); return }
    for (const text of queue.splice(0)) void opened.write(text).catch(() => {})
    try {
      for (let next = await opened.read(); next !== null; next = await opened.read()) {
        messageListener(typeof next === 'string' ? next : new TextDecoder().decode(next))
      }
      finish(opened.closeCode ?? 1005)
    } catch {
      finish(opened.closeCode ?? 1006)
    }
  }, () => finish(1006))
  return {
    send: text => { if (!closed) connection ? void connection.write(text).catch(() => {}) : queue.push(text) },
    close: () => {
      if (connection) void connection.close().catch(() => {})
      finish(1000)
    },
    onMessage: listener => { messageListener = listener },
    onClose: listener => { closeListener = listener },
  }
}

export type Presence = { active: boolean; visible: boolean }

/** What `presence` says for nsh's `lifecycle()`: in front, behind another window, or in the background. */
export function presenceFor(state: 'active' | 'inactive' | 'background'): Presence {
  return { active: state === 'active', visible: state !== 'background' }
}

export interface LiveOptions {
  open: () => LiveSocket
  invalidate: (prefix: QueryKey) => unknown
  /** The folder the user has open, sent as a `watch` so its changes arrive through IDLE. */
  watched?: () => { folder: string; mailAccountId?: number | null } | null
  /** Close code 4401, or a session check that fails after a failed handshake: sign in again. */
  onUnauthorized?: () => void
  /**
   * A browser reports a refused handshake (401, 403) as 1006, like a network failure. After a
   * connection that closed before `ready`, this checks the session (GET /api/auth/session) before
   * trying again: false means the session ended.
   */
  checkSession?: () => Promise<boolean>
  /** Presence at connection time (default active and visible). */
  presence?: () => Presence
  /** This device's desktop notification registration, which presence carries (state/notifications.ts). */
  subscription?: () => string | null
  /** The server has notices waiting for that registration: claim them. */
  onDesktopNotifications?: (subscriptionId: string) => void
  batchMs?: number
  /** Milliseconds between list refreshes while the open folder cannot be watched (default 60 s). */
  unwatchedRefreshMs?: number
  /** Delays before reconnecting; tests shorten them. */
  delay?: (attempt: number, code: number) => number
}

/** Seconds to wait before reconnecting: exponential up to 30 s; 4400 and 4408 (a bad or too many messages) start at 30 s. */
export function reconnectDelay(attempt: number, code: number) {
  const base = code === 4400 || code === 4408 ? 30_000 : 1000
  return Math.min(code === 4400 || code === 4408 ? 120_000 : 30_000, base * 2 ** attempt)
}

export function connectLive(options: LiveOptions) {
  let socket: LiveSocket | null = null
  let stopped = false
  let attempt = 0
  let ready = false
  let pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let unwatched: ReturnType<typeof setInterval> | undefined
  let presence: Presence = options.presence?.() ?? { active: true, visible: true }

  const send = (message: ClientMessage) => socket?.send(JSON.stringify(message))
  const sendPresence = () => {
    const subscriptionId = options.subscription?.()
    send({ type: 'presence', ...presence, ...(subscriptionId ? { subscriptionId } : {}) })
  }
  const flush = () => {
    timer = undefined
    const topics = pending
    pending = new Set()
    for (const key of affectedQueries(topics)) void options.invalidate(key)
  }
  const queue = (topics: string[]) => {
    for (const topic of topics) pending.add(topic)
    if (!timer) timer = setTimeout(flush, options.batchMs ?? 400)
  }
  function stopUnwatched() {
    if (unwatched !== undefined) clearInterval(unwatched)
    unwatched = undefined
  }
  function watch() {
    stopUnwatched()
    if (!ready) return
    const target = options.watched?.()
    if (target) send({ type: 'watch', folder: target.folder, mailAccountId: target.mailAccountId ?? null })
  }
  function schedule(code: number) {
    retry = setTimeout(() => { retry = undefined; if (!stopped) start() }, (options.delay ?? reconnectDelay)(attempt++, code))
  }
  function start() {
    ready = false
    const current = options.open()
    socket = current
    current.onMessage(text => {
      let message: ServerMessage
      try { message = JSON.parse(text) } catch { return }
      if (message.type === 'ready') { attempt = 0; ready = true; watch() }
      // The server sends resync after ready on every connection, and after a gap: refresh everything.
      else if (message.type === 'resync') void options.invalidate([])
      else if (message.type === 'events') queue(message.events.map(event => event.topic))
      else if (message.type === 'desktop-notifications') options.onDesktopNotifications?.(message.subscriptionId)
      else if (message.type === 'watch-unavailable') {
        // No IDLE for the open folder: refresh its list now and then instead, until the next watch.
        const current = options.watched?.()
        if (!current || current.folder !== message.folder) return
        stopUnwatched()
        unwatched = setInterval(() => void options.invalidate(['mail', 'list']), options.unwatchedRefreshMs ?? 60_000)
      }
    })
    current.onClose(code => {
      if (socket === current) socket = null
      stopUnwatched()
      if (stopped) return
      if (code === 4401) return options.onUnauthorized?.()
      if (!ready && code === 1006 && options.checkSession) {
        // The handshake failed: an ended session looks the same as a network failure here.
        options.checkSession().then(valid => {
          if (stopped) return
          if (valid) schedule(code)
          else options.onUnauthorized?.()
        }, () => { if (!stopped) schedule(code) })
        return
      }
      schedule(code)
    })
    sendPresence()
  }
  start()
  return {
    /** Sends the current watched folder again (call when the open folder changes). */
    watch,
    /** Says whether the app is in front and visible (from nsh's `lifecycle()`); a hidden client gets no foreground invalidations. */
    presence(next: Presence) {
      if (next.active === presence.active && next.visible === presence.visible) return
      presence = next
      sendPresence()
    },
    /** Sends presence again with the current registration (call when it changes). */
    subscribe: sendPresence,
    stop() {
      stopped = true
      clearTimeout(timer)
      clearTimeout(retry)
      stopUnwatched()
      socket?.close()
    },
  }
}

/** Callbacks connecting `connectLive` to a signed-in workspace without importing `state/workspace`. */
export interface LiveCallbacks {
  invalidate(prefix: QueryKey): unknown
  watched(): { folder: string; mailAccountId?: number | null } | null
  checkSession(): Promise<boolean>
  onUnauthorized(): void
  /** This device's desktop notification registration, and the claim of its waiting notices. */
  subscription?(): string | null
  onDesktopNotifications?(subscriptionId: string): void
}

/**
 * Connects a signed-in session to /live (mode "api"): watches the open folder, reports presence
 * from the app's lifecycle, and notifies on session end. Call inside a component.
 */
export function startSessionLive(
  url: string | (() => string),
  callbacks: LiveCallbacks,
  open: (url: string) => LiveSocket = browserSocket,
) {
  const live = connectLive({
    open: () => open(typeof url === 'function' ? url() : url),
    invalidate: callbacks.invalidate,
    watched: callbacks.watched,
    presence: () => presenceFor(lifecycle()),
    subscription: callbacks.subscription,
    onDesktopNotifications: callbacks.onDesktopNotifications,
    checkSession: callbacks.checkSession,
    onUnauthorized: callbacks.onUnauthorized,
  })
  effect(() => { callbacks.watched(); live.watch() })
  effect(() => { live.presence(presenceFor(lifecycle())) })
  effect(() => { if (callbacks.subscription?.()) live.subscribe() })
  cleanup(() => live.stop())
  return live
}
