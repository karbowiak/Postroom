import { allowedOrigin, sessionByToken } from './auth'
import { sessionById, sessionsByIds } from './browser-sessions'
import { withAccount } from './account-context'
import { eventCursor, eventsByIds } from './events'
import { watchFolder, unwatchFolder } from './live-mail'
import { authDb } from './accounts'
import { safeError } from './db'
import { startPolling } from './polling'
import { listenForLiveChanges, type LiveSignal } from './live-notifications'
import { createLiveBatches, type LiveBatch } from './live-batches'
import { createLiveClients } from './live-clients'
import { status } from './status'
import { systemInfo } from './system-info'
import { aiUsageSummary } from './ai-usage'
import { MAIL_ARRIVAL_GRACE_MS } from './mail-arrival-readiness'
import {
  liveSubscriptions,
  type LiveSubscription,
  type LiveMessage,
  type LiveSnapshots,
  type LiveEvent,
} from '../../shared/live'

type Peer = {
  id: string
  request: Pick<Request, 'url' | 'headers'>
  context: Record<string, unknown>
  send: (data: LiveMessage) => unknown
  close: (code?: number, reason?: string) => unknown
  bufferedAmount?: number
}
type Client = {
  peer: Peer
  accountId: string
  sessionHash: string
  expiresAt: number
  cursor: number
  window: number
  messages: number
  visible: boolean
  topics: Set<LiveSubscription>
  subscriptionId?: string
  active?: boolean
  lastSeenAt: number
}
const clients = createLiveClients<Client>()
const activeRuns = new Set<string>()
const sessionChanges = new Set<Promise<void>>()
const desktopWakes = new Set<ReturnType<typeof setTimeout>>()
let batches: ReturnType<typeof createLiveBatches> | undefined
let starting: Promise<void> | undefined
let stopping: Promise<void> | undefined
let stopListener: (() => Promise<void>) | undefined
let stopHeartbeat: (() => Promise<void>) | undefined
let stopSampler: (() => Promise<void>) | undefined

function accountClients(accountId: string) {
  return clients.account(accountId)
}
function send(client: Client, message: LiveMessage) {
  if (!clients.has(client)) return
  if ((client.peer.bufferedAmount || 0) > 1024 * 1024) {
    void disconnect(client, 1013, 'Client is too slow').catch(logError)
    return
  }
  client.peer.send(message)
}
const logError = (error: unknown) => console.error('[live updates]', safeError(error))
async function disconnect(client: Client, code: number, reason: string) {
  if (!clients.has(client)) return
  try {
    client.peer.close(code, reason)
  } finally {
    await socketClose(client.peer)
  }
}
async function authorizedClients(accountId: string, candidates = accountClients(accountId)) {
  const sessions = new Map(
    (await sessionsByIds([...new Set(candidates.map(client => client.sessionHash))])).map(row => [
      row.session_hash,
      row,
    ]),
  )
  const authorized: Client[] = []
  for (const client of candidates) {
    if (!clients.has(client)) continue
    const session = sessions.get(client.sessionHash)
    if (session?.account_id !== accountId) {
      await disconnect(client, 4401, 'Session expired')
    } else {
      client.expiresAt = session.expires_at
      authorized.push(client)
    }
  }
  return authorized
}
async function snapshotsFor(accountId: string, batch: LiveBatch, events: LiveEvent[], targets: Client[]) {
  const visible = targets.filter(client => client.visible)
  const snapshots: LiveSnapshots = {}
  // Usage and queue events refresh their own panels; they do not change the workspace status.
  const statusEvent = events.some(event => event.topic !== 'ai-usage' && event.topic !== 'queue')
  if (visible.length && (batch.resync || batch.status || statusEvent)) {
    snapshots.status = await status()
    if (
      snapshots.status.runs.some(run => run.status === 'running') ||
      snapshots.status.embeddings.queue.running ||
      snapshots.status.classification.queue.running
    ) {
      activeRuns.add(accountId)
    } else {
      activeRuns.delete(accountId)
    }
  }
  if ((batch.system || batch.resync) && visible.some(client => client.topics.has('system'))) {
    snapshots.system = await systemInfo()
  }
  if (
    (batch.usage || batch.resync || events.some(event => event.topic === 'ai-usage')) &&
    visible.some(client => client.topics.has('ai-usage'))
  ) {
    snapshots.usage = await aiUsageSummary()
  }
  return snapshots
}
function clientSnapshots(client: Client, snapshots: LiveSnapshots): LiveSnapshots {
  if (!client.visible) return {}
  return {
    status: snapshots.status,
    system: client.topics.has('system') ? snapshots.system : undefined,
    usage: client.topics.has('ai-usage') ? snapshots.usage : undefined,
  }
}
async function deliver(accountId: string, batch: LiveBatch) {
  const targets = await authorizedClients(accountId)
  if (!targets.length) return
  await withAccount(accountId, async () => {
    const events = await eventsByIds([...batch.ids])
    const snapshots = await snapshotsFor(accountId, batch, events, targets)
    for (const client of targets) {
      client.cursor = Math.max(client.cursor, ...events.map(event => event.id))
      const own = clientSnapshots(client, snapshots)
      if (!batch.resync && !events.length && !own.status && !own.system && !own.usage) continue
      send(
        client,
        batch.resync
          ? { type: 'resync', accountId, ...own }
          : { type: 'events', accountId, cursor: client.cursor, events, ...own },
      )
    }
  })
}
async function sessionChanged(hash: string) {
  const targets = clients.session(hash)
  if (!targets.length) return
  const session = await sessionById(hash)
  for (const client of targets) {
    if (session?.account_id !== client.accountId) await disconnect(client, 4401, 'Session expired')
    else client.expiresAt = session.expires_at
  }
}
async function wakeDesktop(accountId: string, subscriptionId: string) {
  const candidates = accountClients(accountId).filter(client => client.subscriptionId === subscriptionId)
  if (!candidates.length) return
  const device = await authDb()
    .prepare(
      "SELECT session_hash FROM push_subscriptions WHERE account_id=? AND id=? AND transport='desktop'",
    )
    .get<{ session_hash: string }>(accountId, subscriptionId)
  if (!device) return
  const targets = await authorizedClients(
    accountId,
    candidates.filter(client => client.sessionHash === device.session_hash),
  )
  for (const client of targets) {
    if (client.subscriptionId === subscriptionId) {
      send(client, { type: 'desktop-notifications', subscriptionId })
    }
  }
}
function scheduleDesktopWake({
  accountId,
  subscriptionId,
  availableAt,
}: Extract<LiveSignal, { kind: 'desktop' }>) {
  if (!accountClients(accountId).some(client => client.subscriptionId === subscriptionId)) return
  const delay = availableAt - Date.now()
  if (delay > MAIL_ARRIVAL_GRACE_MS) return
  if (delay <= 0) {
    void wakeDesktop(accountId, subscriptionId).catch(logError)
    return
  }
  const timer = setTimeout(() => {
    desktopWakes.delete(timer)
    void wakeDesktop(accountId, subscriptionId).catch(logError)
  }, delay)
  timer.unref()
  desktopWakes.add(timer)
}
function signal(input: LiveSignal) {
  if (input.kind === 'event') {
    if (accountClients(input.accountId).length) batches?.queue(input.accountId, { id: input.id })
    return
  }
  if (input.kind === 'desktop') {
    scheduleDesktopWake(input)
    return
  }
  const work = sessionChanged(input.hash)
    .catch(logError)
    .finally(() => sessionChanges.delete(work))
  sessionChanges.add(work)
}
function reconnect() {
  for (const accountId of clients.accounts()) {
    batches?.queue(accountId, { resync: true })
  }
}
async function heartbeat() {
  for (const client of clients.values()) {
    if (client.expiresAt <= Date.now()) await disconnect(client, 4401, 'Session expired')
    else if (Date.now() - client.lastSeenAt > 60000) await disconnect(client, 1001, 'Connection timed out')
    else send(client, { type: 'heartbeat', cursor: client.cursor })
  }
}
async function sample() {
  for (const accountId of clients.accounts()) {
    const visible = accountClients(accountId).filter(client => client.visible)
    const system = visible.some(client => client.topics.has('system'))
    const usage = visible.some(client => client.topics.has('ai-usage'))
    if (system || usage || activeRuns.has(accountId)) {
      batches?.queue(accountId, { system, usage, status: activeRuns.has(accountId) })
    }
  }
}
export async function startSocketHub() {
  if (stopping) await stopping
  if (stopListener) return
  if (starting) return starting
  starting = (async () => {
    batches = createLiveBatches(deliver, (accountId, error) => {
      logError(error)
      for (const client of accountClients(accountId)) {
        void disconnect(client, 1011, 'Live updates unavailable').catch(logError)
      }
    })
    stopListener = await listenForLiveChanges(signal, reconnect)
    stopHeartbeat = startPolling(heartbeat, 20000, logError)
    stopSampler = startPolling(sample, 30000, logError)
  })().finally(() => {
    starting = undefined
  })
  return starting
}
export async function stopSocketHub() {
  if (stopping) return stopping
  stopping = (async () => {
    await starting
    await stopListener?.()
    stopListener = undefined
    for (const timer of desktopWakes) clearTimeout(timer)
    desktopWakes.clear()
    for (const client of [...clients.values()]) await disconnect(client, 1012, 'Server restarting')
    await Promise.all([stopHeartbeat?.(), stopSampler?.(), batches?.stop(), ...sessionChanges])
    stopHeartbeat = stopSampler = undefined
    batches = undefined
    activeRuns.clear()
  })().finally(() => {
    stopping = undefined
  })
  return stopping
}
export async function socketIdentity(request: Pick<Request, 'url' | 'headers'>) {
  if (!allowedOrigin(request.headers.get('origin'))) return { status: 403 as const }
  const token = request.headers.get('cookie')?.match(/(?:^|;\s*)imapmcp_session=([^;]+)/)?.[1]
  const identity = token ? await sessionByToken(token) : undefined
  if (!identity || !token) return { status: 401 as const }
  if (accountClients(identity.account_id).length >= 10) return { status: 429 as const }
  return {
    status: 200 as const,
    accountId: identity.account_id,
    sessionHash: identity.session_hash,
    expiresAt: identity.expires_at,
  }
}
export async function socketOpen(peer: Peer) {
  await startSocketHub()
  const identity = await socketIdentity(peer.request)
  if (identity.status !== 200) {
    peer.close(4401, 'Authentication required')
    return
  }
  const cursor = await withAccount(identity.accountId, eventCursor)
  if (accountClients(identity.accountId).length >= 10) {
    peer.close(4429, 'Connection limit exceeded')
    return
  }
  const registered = clients.add({
    peer,
    accountId: identity.accountId,
    sessionHash: identity.sessionHash,
    expiresAt: identity.expiresAt,
    cursor,
    window: Date.now(),
    messages: 0,
    visible: true,
    topics: new Set(),
    lastSeenAt: Date.now(),
  })
  if (!registered) {
    peer.close(1011, 'Connection unavailable')
    return
  }
  peer.send({ type: 'ready', cursor })
  batches?.queue(identity.accountId, { status: true })
}
async function presence(client: Client, input: Record<string, unknown>) {
  const id = input.subscriptionId
  if (
    typeof input.active !== 'boolean' ||
    !(id === null || (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))
  ) {
    return false
  }
  if (input.visible !== undefined && typeof input.visible !== 'boolean') return false
  const owned =
    id &&
    (await authDb()
      .prepare('SELECT 1 FROM push_subscriptions WHERE id=? AND account_id=?')
      .get(id, client.accountId))
  client.subscriptionId = owned ? (id as string) : undefined
  client.active = input.active
  const wasVisible = client.visible
  client.visible = typeof input.visible === 'boolean' ? input.visible : input.active
  if (!wasVisible && client.visible) batches?.queue(client.accountId, { resync: true })
  return true
}
function subscribe(client: Client, input: Record<string, unknown>) {
  if (
    !Array.isArray(input.topics) ||
    input.topics.length > liveSubscriptions.length ||
    !input.topics.every(topic => liveSubscriptions.includes(topic))
  ) {
    return false
  }
  client.topics = new Set(input.topics as LiveSubscription[])
  if (client.visible) {
    batches?.queue(client.accountId, {
      system: client.topics.has('system'),
      usage: client.topics.has('ai-usage'),
    })
  }
  return true
}
async function handleMessage(client: Client, input: Record<string, unknown>) {
  if (input.type === 'ping') {
    send(client, { type: 'pong' })
    return true
  }
  if (input.type === 'presence') return presence(client, input)
  if (input.type === 'subscribe') return subscribe(client, input)
  if (input.type === 'watch' && typeof input.folder === 'string' && input.folder.length <= 500) {
    const mailAccountId = Number.isSafeInteger(input.mailAccountId)
      ? (input.mailAccountId as number)
      : undefined
    if (!(await watchFolder(client.peer.id, client.accountId, input.folder, mailAccountId))) {
      send(client, { type: 'watch-unavailable', folder: input.folder })
    }
    return true
  }
  return false
}
export async function socketMessage(peer: Peer, message: { text: () => string }) {
  const client = clients.get(peer)
  if (!client) {
    peer.close(4401, 'Session expired')
    return
  }
  if (Date.now() - client.window > 60000) {
    client.window = Date.now()
    client.messages = 0
  }
  const text = message.text()
  if (text.length > 1024 || ++client.messages > 120) {
    await disconnect(client, 4408, 'Message limit exceeded')
    return
  }
  const session = await sessionById(client.sessionHash)
  if (!clients.has(client)) return
  if (session?.account_id !== client.accountId) {
    await disconnect(client, 4401, 'Session expired')
    return
  }
  client.expiresAt = session.expires_at
  client.lastSeenAt = Date.now()
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    /* Validated below. */
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    await disconnect(client, 4400, 'Invalid message')
    return
  }
  if (!(await handleMessage(client, input as Record<string, unknown>))) {
    await disconnect(client, 4400, 'Unsupported message')
  }
}
export async function socketClose(peer: Peer) {
  const client = clients.remove(peer)
  if (!client) return
  if (!accountClients(client.accountId).length) activeRuns.delete(client.accountId)
  await unwatchFolder(peer.id)
}
export async function notificationDeviceActive(accountId: string, subscriptionId: string) {
  for (const client of accountClients(accountId)) {
    if (
      client.subscriptionId === subscriptionId &&
      client.active &&
      Date.now() - client.lastSeenAt < 45000 &&
      (await sessionById(client.sessionHash))?.account_id === accountId
    ) {
      if (clients.has(client)) return true
    }
  }
  return false
}
