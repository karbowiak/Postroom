// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { useLiveUpdates } from '../app/composables/useLiveUpdates'
import { useAccountQuery, useAiConnection } from '../app/composables/useAccountQuery'
import { useLiveSubscription } from '../app/composables/useLiveSubscription'
import { useWorkspaceStore } from '../app/stores/workspace'
import { accountQueries } from './helpers/queries'

const auth = vi.hoisted(() => ({ refresh: vi.fn(), cancel: vi.fn() }))
vi.mock('../app/composables/useSessionRenewal', () => ({ useSessionRenewal: () => auth }))
vi.mock('../app/composables/useNotifications', () => ({
  useNotifications: () => ({ state: { value: { id: null } }, initialize: async () => {} }),
}))
class Socket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: Socket[] = []
  readyState = 0
  sent: string[] = []
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  onerror?: () => void
  constructor(_url: string) {
    Socket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
  receive(input: unknown) {
    this.onmessage?.({ data: JSON.stringify(input) })
  }
  open() {
    this.readyState = 1
    this.onopen?.()
    this.receive({ type: 'ready', cursor: 0 })
  }
}
let wrapper: VueWrapper | undefined
let visible = true
beforeEach(() => {
  vi.useFakeTimers()
  visible = true
  Socket.instances = []
  auth.refresh.mockReset().mockResolvedValue(true)
  auth.cancel.mockReset()
  vi.stubGlobal('WebSocket', Socket)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (visible ? 'visible' : 'hidden'))
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
async function app(subscription = false, settings = false) {
  let live!: ReturnType<typeof useLiveUpdates>
  const initial = { account: { id: 'fixture' }, serverTime: 'initial' }
  const queries = accountQueries({
    status: initial,
    'mail-bundles': { counts: [] },
    'system-info': { marker: 'initial' },
  })
  const events = vi.fn()
  wrapper = mount(
    defineComponent({
      setup() {
        live = useLiveUpdates('fixture', events)
        useAccountQuery('mail-bundles', request => request('/api/mail/bundles'))
        if (subscription) useLiveSubscription('system')
        if (settings) {
          useAiConnection()
          useAiConnection()
        }
        return () => h('div')
      },
    }),
    { global: { plugins: queries.plugins } },
  )
  await vi.advanceTimersByTimeAsync(0)
  const socket = Socket.instances[0]!
  socket.open()
  socket.receive({ type: 'events', accountId: 'fixture', events: [], cursor: 0, status: initial })
  await vi.advanceTimersByTimeAsync(500)
  queries.request.mockClear()
  events.mockClear()
  return { ...queries, socket, events, live, store: useWorkspaceStore(queries.pinia) }
}
describe('Push-driven frontend state', () => {
  it('updates the app badge with Inbox counts when a mail snapshot is present', async () => {
    const setAppBadge = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { setAppBadge })
    const view = await app()
    expect(setAppBadge).not.toHaveBeenCalled()
    view.socket.receive({
      type: 'events',
      accountId: 'fixture',
      cursor: 1,
      events: [],
      status: {
        mail: {
          mailboxes: [
            { path: 'INBOX', unread: 2 },
            { path: 'Inbox', unread: 3 },
            { path: 'Junk', unread: 8 },
          ],
        },
      },
    })
    expect(setAppBadge).toHaveBeenCalledExactlyOnceWith(5)
  })
  it('refreshes the shared AI connection once when settings change', async () => {
    const view = await app(false, true)
    view.socket.receive({
      type: 'events',
      accountId: 'fixture',
      cursor: 1,
      events: [{ id: 1, topic: 'settings' }],
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(view.request.mock.calls.filter(([url]) => url === '/api/settings/ai/connection')).toHaveLength(1)
  })
  it('keeps healthy idle connections free of data API polling', async () => {
    const view = await app()
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(20000)
      view.socket.receive({ type: 'heartbeat', cursor: 0 })
    }
    expect(view.request).not.toHaveBeenCalled()
    expect(view.events).not.toHaveBeenCalled()
    expect(Socket.instances).toHaveLength(1)
  })
  it('ignores another account before touching state, and applies own snapshots without fetching them', async () => {
    const view = await app()
    const before = view.store.socketState
    await vi.advanceTimersByTimeAsync(1000)
    view.socket.receive({
      type: 'events',
      accountId: 'other',
      cursor: 1,
      events: [{ id: 1, topic: 'tags' }],
      status: { account: { id: 'other' } },
      system: { marker: 'private' },
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(view.store.socketState).toBe(before)
    expect(view.events).not.toHaveBeenCalled()
    expect(view.request).not.toHaveBeenCalled()
    expect(view.cache.getQueryData(['fixture', 'system-info'])).toEqual({ marker: 'initial' })
    view.socket.receive({
      type: 'events',
      accountId: 'fixture',
      cursor: 2,
      events: [{ id: 2, topic: 'tags' }],
      status: { account: { id: 'fixture' }, serverTime: 'fresh' },
      system: { marker: 'fresh' },
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(view.cache.getQueryData(['fixture', 'status'])).toMatchObject({ serverTime: 'fresh' })
    expect(view.cache.getQueryData(['fixture', 'system-info'])).toEqual({ marker: 'fresh' })
    expect(view.request.mock.calls.map(([url]) => url)).toEqual(['/api/mail/bundles'])
  })
  it('defers hidden-tab fetches and coalesces them into one refresh on return', async () => {
    const view = await app()
    visible = false
    document.dispatchEvent(new Event('visibilitychange'))
    for (let id = 1; id <= 20; id++) {
      view.socket.receive({
        type: 'events',
        accountId: 'fixture',
        cursor: id,
        events: [{ id, topic: 'mail' }],
      })
    }
    await vi.advanceTimersByTimeAsync(10000)
    expect(view.request).not.toHaveBeenCalled()
    expect(view.events).not.toHaveBeenCalled()
    visible = true
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(500)
    expect(view.request).toHaveBeenCalledTimes(1)
    expect(view.events).toHaveBeenCalledTimes(1)
  })
  it('backs off after failed refetches and retries until the live data recovers', async () => {
    const view = await app()
    view.request.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline'))
    view.socket.receive({
      type: 'events',
      accountId: 'fixture',
      cursor: 1,
      events: [{ id: 1, topic: 'mail' }],
    })
    await vi.advanceTimersByTimeAsync(400)
    expect(view.cache.getEntries({ key: ['fixture', 'mail-bundles'] })[0]!.state.value.status).toBe('error')
    expect(view.request).toHaveBeenCalledTimes(1)
    expect(view.events).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1999)
    expect(view.request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(view.request).toHaveBeenCalledTimes(2)
    expect(view.events).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3999)
    expect(view.request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(view.request).toHaveBeenCalledTimes(3)
    expect(view.events).toHaveBeenCalledExactlyOnceWith(new Set(['resync']))
    await vi.advanceTimersByTimeAsync(5000)
    expect(view.request).toHaveBeenCalledTimes(3)
  })
  it('registers private snapshot subscriptions and releases them on unmount', async () => {
    const view = await app(true)
    expect(view.store.subscriptions.system).toBe(1)
    expect(view.socket.sent.map(text => JSON.parse(text))).toContainEqual({
      type: 'subscribe',
      topics: ['system'],
    })
    wrapper!.unmount()
    wrapper = undefined
    expect(view.store.subscriptions.system).toBe(0)
    expect(view.socket.readyState).toBe(3)
  })

  it('pauses recovery before sign-out and can resume if sign-out fails', async () => {
    const view = await app()
    view.live.pause()
    auth.refresh.mockClear()
    expect(auth.cancel).toHaveBeenCalledOnce()
    view.socket.onclose?.({ code: 4401 })
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(120000)
    expect(auth.refresh).not.toHaveBeenCalled()
    expect(Socket.instances).toHaveLength(1)
    expect(view.store.socketState).toBe('offline')
    view.live.resume()
    await Promise.resolve()
    await Promise.resolve()
    expect(auth.refresh).toHaveBeenCalledOnce()
    expect(Socket.instances).toHaveLength(2)
  })
})
