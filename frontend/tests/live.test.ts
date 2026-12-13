import { expect, test } from 'nsh/test'
import { affectedQueries, connectLive, nativeSocket, presenceFor, reconnectDelay } from '../platform/live'
import type { LiveSocket } from '../platform/live'

function fakeSocket() {
  const sent: string[] = []
  let message: (text: string) => void = () => {}
  let close: (code: number) => void = () => {}
  const socket: LiveSocket = {
    send: text => { sent.push(text) }, close: () => close(1000),
    onMessage: listener => { message = listener }, onClose: listener => { close = listener },
  }
  return { socket, sent, receive: (value: unknown) => message(JSON.stringify(value)), drop: (code: number) => close(code) }
}

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('maps topics to query prefixes and refreshes everything for unknown ones', () => {
  expect(affectedQueries(['mail'])).toEqual([['mail', 'list'], ['mail', 'files'], ['mail', 'message'], ['mail', 'drafts'], ['mail', 'folders'], ['tags', 'summary'], ['status']])
  expect(affectedQueries(['queue', 'activity']).length).toBe(6)
  // The data export's progress comes as `activity`, its job's state as `queue`.
  for (const topic of ['queue', 'activity']) expect(affectedQueries([topic])).toContainEqual(['settings', 'export'])
  expect(affectedQueries(['something-new'])).toEqual([[]])
})

test('maps ai-usage and system to their views', () => {
  expect(affectedQueries(['ai-usage'])).toEqual([['ai', 'tagging'], ['ai', 'embeddings'], ['activity']])
  // Sync health and model usage never refetch settings, which would rebuild their forms.
  for (const topic of ['connection', 'ai-usage']) {
    expect(affectedQueries([topic]).some(key => key[0] === 'configuration' || key[0] === 'settings')).toBe(false)
  }
  expect(affectedQueries(['system'])).toEqual([['status']])
})

test('batches events into invalidations and watches the open folder', async () => {
  const fake = fakeSocket()
  const invalidated: unknown[] = []
  const live = connectLive({ open: () => fake.socket, invalidate: key => invalidated.push(key), watched: () => ({ folder: 'INBOX', mailAccountId: 2 }), batchMs: 10 })
  fake.receive({ type: 'ready', cursor: 1 })
  // Ready alone refreshes nothing: the resync that follows it does.
  expect(invalidated).toEqual([])
  expect(fake.sent.map(text => JSON.parse(text).type)).toEqual(['presence', 'watch'])
  fake.receive({ type: 'resync', accountId: '1' })
  expect(invalidated).toEqual([[]])
  fake.receive({ type: 'events', accountId: '1', cursor: 2, events: [{ id: 2, topic: 'mail', payload: {}, created_at: 0 }] })
  fake.receive({ type: 'events', accountId: '1', cursor: 3, events: [{ id: 3, topic: 'mail', payload: {}, created_at: 0 }] })
  await tick(30)
  expect(invalidated.slice(1)).toEqual([['mail', 'list'], ['mail', 'files'], ['mail', 'message'], ['mail', 'drafts'], ['mail', 'folders'], ['tags', 'summary'], ['status']])
  live.stop()
})

test('asks for a new session on close code 4401', () => {
  const fake = fakeSocket()
  let unauthorized = false
  connectLive({ open: () => fake.socket, invalidate: () => {}, onUnauthorized: () => { unauthorized = true } })
  fake.drop(4401)
  expect(unauthorized).toBe(true)
})

test('waits longer after a bad or too many messages (4400, 4408)', () => {
  expect(reconnectDelay(0, 1006)).toBe(1000)
  expect(reconnectDelay(5, 1006)).toBe(30_000)
  expect(reconnectDelay(0, 4400)).toBe(30_000)
  expect(reconnectDelay(0, 4408)).toBe(30_000)
  expect(reconnectDelay(4, 4408)).toBe(120_000)
  const delays: [number, number][] = []
  const fake = fakeSocket()
  const live = connectLive({ open: () => fake.socket, invalidate: () => {}, delay: (attempt, code) => { delays.push([attempt, code]); return 60_000 } })
  fake.drop(4408)
  expect(delays).toEqual([[0, 4408]])
  live.stop()
})

test('checks the session after a failed handshake before trying again', async () => {
  const sockets: ReturnType<typeof fakeSocket>[] = []
  let checks = 0
  let valid = true
  let unauthorized = 0
  const live = connectLive({
    open: () => { const fake = fakeSocket(); sockets.push(fake); return fake.socket },
    invalidate: () => {},
    checkSession: async () => { checks++; return valid },
    onUnauthorized: () => { unauthorized++ },
    delay: () => 5,
  })
  // A 401 on the upgrade shows as 1006 before ready: check the session, then retry.
  sockets[0]!.drop(1006)
  await tick(30)
  expect(checks).toBe(1)
  expect(sockets.length).toBe(2)
  // Once ready, a 1006 is a network drop: retry without asking.
  sockets[1]!.receive({ type: 'ready', cursor: 1 })
  sockets[1]!.drop(1006)
  await tick(30)
  expect(checks).toBe(1)
  expect(sockets.length).toBe(3)
  // An ended session stops the retries.
  valid = false
  sockets[2]!.drop(1006)
  await tick(30)
  expect(checks).toBe(2)
  expect(unauthorized).toBe(1)
  expect(sockets.length).toBe(3)
  live.stop()
})

test('refreshes the open list while its folder cannot be watched', async () => {
  const fake = fakeSocket()
  const invalidated: unknown[] = []
  let folder = 'Projects'
  const live = connectLive({ open: () => fake.socket, invalidate: key => invalidated.push(key), watched: () => ({ folder }), unwatchedRefreshMs: 10 })
  fake.receive({ type: 'ready', cursor: 1 })
  // Another folder's notice does nothing.
  fake.receive({ type: 'watch-unavailable', folder: 'INBOX' })
  await tick(35)
  expect(invalidated).toEqual([])
  fake.receive({ type: 'watch-unavailable', folder: 'Projects' })
  await tick(35)
  expect(invalidated.length >= 2).toBe(true)
  expect(invalidated[0]).toEqual(['mail', 'list'])
  // A new watch stops the refreshes.
  folder = 'INBOX'
  live.watch()
  const count = invalidated.length
  await tick(35)
  expect(invalidated.length).toBe(count)
  live.stop()
})

test('sends presence as the app moves to the background and back', () => {
  expect(presenceFor('active')).toEqual({ active: true, visible: true })
  expect(presenceFor('inactive')).toEqual({ active: false, visible: true })
  expect(presenceFor('background')).toEqual({ active: false, visible: false })
  const fake = fakeSocket()
  const live = connectLive({ open: () => fake.socket, invalidate: () => {}, presence: () => presenceFor('inactive') })
  live.presence(presenceFor('inactive'))
  live.presence(presenceFor('background'))
  live.presence(presenceFor('active'))
  expect(fake.sent.map(text => JSON.parse(text))).toEqual([
    { type: 'presence', active: false, visible: true },
    { type: 'presence', active: false, visible: false },
    { type: 'presence', active: true, visible: true },
  ])
  live.stop()
})

test('the native socket passes headers, queues writes until open and reports the close code', async () => {
  const written: string[] = []
  const reads = ['{"type":"ready","cursor":1}', null]
  let given: { url: string; headers?: Record<string, string> } | null = null
  const connection = {
    write: async (text: string) => { written.push(text) },
    read: async () => { await tick(1); return reads.shift() ?? null },
    close: async () => {},
    closeCode: 4401,
  }
  const connectTo = (async (url: string, options?: { headers?: Record<string, string> } | null) => {
    given = { url, headers: options?.headers }
    return connection
  }) as unknown as Parameters<typeof nativeSocket>[2]
  const socket = nativeSocket('wss://postroom.example/live', { cookie: 'imapmcp_session=synthetic', origin: 'https://postroom.example' }, connectTo)
  const messages: string[] = []
  let code = 0
  socket.onMessage(text => messages.push(text))
  socket.onClose(value => { code = value })
  socket.send('{"type":"ping"}')
  await tick(30)
  expect(given).toEqual({ url: 'wss://postroom.example/live', headers: { cookie: 'imapmcp_session=synthetic', origin: 'https://postroom.example' } })
  expect(written).toEqual(['{"type":"ping"}'])
  expect(messages).toEqual(['{"type":"ready","cursor":1}'])
  expect(code).toBe(4401)
})

test('carries the desktop registration in presence and claims what the server wakes it for', () => {
  const fake = fakeSocket()
  let device: string | null = null
  const claimed: string[] = []
  const live = connectLive({
    open: () => fake.socket, invalidate: () => {}, subscription: () => device,
    onDesktopNotifications: id => claimed.push(id),
  })
  expect(JSON.parse(fake.sent[0]!)).toEqual({ type: 'presence', active: true, visible: true })
  // Registered: presence says so again, with the device.
  device = 'f'.repeat(64)
  live.subscribe()
  expect(JSON.parse(fake.sent.at(-1)!)).toEqual({ type: 'presence', active: true, visible: true, subscriptionId: device })
  live.presence({ active: false, visible: true })
  expect(JSON.parse(fake.sent.at(-1)!).subscriptionId).toBe(device)
  fake.receive({ type: 'desktop-notifications', subscriptionId: device })
  expect(claimed).toEqual([device])
  live.stop()
})
