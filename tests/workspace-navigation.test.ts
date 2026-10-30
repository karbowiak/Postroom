// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterView, useRoute, useRouter } from 'vue-router'
import { createPinia } from 'pinia'
import { PiniaColada } from '@pinia/colada'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, Suspense, watch } from 'vue'
import { useWorkspace } from '../app/composables/useWorkspace'
import { useWorkspaceStore } from '../app/stores/workspace'

let wrapper: VueWrapper<any>
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
})
async function create(path = '/contacts') {
  let workspace!: Awaited<ReturnType<typeof useWorkspace>>
  const request = vi.fn(async (url: string, _options?: Record<string, unknown>) => {
    if (url === '/api/status') {
      return {
        mail: { messages: 1, remoteMessages: 1, mailboxes: [], live: { state: 'live', idling: true } },
        runs: [],
      }
    }
    if (url === '/api/tags') return { tags: [] }
    if (url === '/api/mail/1') return { id: 1, subject: 'Message', folder: 'INBOX' }
    if (url.startsWith('/api/mail/')) return { id: 2, subject: 'Archived', folder: 'Archive/2025' }
    if (url === '/api/mail') {
      return { messages: [{ id: 1, subject: 'Message', flags: [] }], total: 1, nextOffset: null }
    }
    return { contacts: [], events: [], total: 0, nextOffset: null }
  })
  for (const [key, value] of Object.entries({
    ref,
    computed,
    watch,
    onMounted,
    onBeforeUnmount,
    useRoute,
    useRouter,
    useWorkspaceStore,
    useToast: () => ({ add: () => {} }),
    useQueryCache: undefined,
    useRequestFetch: () => request,
    useNuxtData: () => ({ data: ref({ user: { accountId: 'test-user' } }) }),
    useLiveUpdates: () => ({ socketState: 'live' }),
    useAsyncData: async (_key: string, fn: () => Promise<any>) => ({
      data: ref(await fn()),
      error: ref(null),
    }),
  })) {
    if (value) vi.stubGlobal(key, value)
  }
  vi.stubGlobal('$fetch', request)
  const Page = defineComponent({
    async setup() {
      workspace = await useWorkspace()
      return () =>
        h('div', [
          h('button', { onClick: () => workspace.read(1) }, 'Open message'),
          h('span', workspace.message.value?.subject || 'List'),
        ])
    },
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: Page }],
  })
  await router.push(path)
  await router.isReady()
  wrapper = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(RouterView) }) }),
    { global: { plugins: [createPinia(), PiniaColada, router] } },
  )
  await flushPromises()
  return {
    router,
    request,
    get state() {
      return workspace
    },
  }
}
describe('Workspace navigation and history', () => {
  it('toggles the active bundle off and restores the folder, search, filter and page', async () => {
    const app = await create('/mail/folder/Archive/2025?q=receipt&mode=hybrid')
    app.state.mailTab.value = 'unread'
    await flushPromises()
    app.state.offset.value = 50
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3')
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.fullPath).toBe('/mail/folder/Archive/2025?q=receipt&mode=hybrid')
    expect(app.state.tagFilter.value).toBeUndefined()
    expect(app.state.folder.value).toBe('Archive/2025')
    expect(app.state.search.value).toBe('receipt')
    expect(app.state.mode.value).toBe('hybrid')
    expect(app.state.mailTab.value).toBe('unread')
    expect(app.state.offset.value).toBe(50)
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: 'Archive/2025', query: 'receipt', mode: 'hybrid', unread: true, offset: 50 },
    })
    app.router.back()
    await flushPromises()
    expect(app.state.tagFilter.value).toBe(3)
    app.router.forward()
    await flushPromises()
    expect(app.state.tagFilter.value).toBeUndefined()
    expect(app.state.offset.value).toBe(50)
  })
  it('keeps the original return view while switching between bundles', async () => {
    const app = await create('/mail/inbox')
    await app.state.chooseBundle(3)
    await flushPromises()
    await app.state.chooseBundle(4)
    await flushPromises()
    expect(app.state.tagFilter.value).toBe(4)
    await app.state.chooseBundle(4)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
    expect(app.state.tagFilter.value).toBeUndefined()
  })
  it('restores an originating open message even when its URL is already active', async () => {
    const app = await create('/mail/1')
    await app.state.chooseBundle(3)
    await flushPromises()
    await app.state.read(1)
    await flushPromises()
    expect(app.state.tagFilter.value).toBe(3)
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/1')
    expect(app.state.message.value?.id).toBe(1)
    expect(app.state.tagFilter.value).toBeUndefined()
    expect(app.state.folder.value).toBe('INBOX')
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
  })
  it('uses Inbox when deselecting a directly opened bundle without an earlier view', async () => {
    const app = await create('/mail/bundle/3')
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
    expect(app.state.tagFilter.value).toBeUndefined()
  })
  it('returns from a message to the mail list before returning to contacts', async () => {
    const app = await create()
    await app.router.push('/mail/inbox')
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/1')
    expect(app.state.message.value?.id).toBe(1)
    expect(app.state.result.value.messages).toHaveLength(1)
    app.router.back()
    await flushPromises()
    await nextTick()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
    expect(app.state.message.value).toBeNull()
    app.router.forward()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/1')
    expect(app.state.message.value?.id).toBe(1)
    app.router.back()
    await flushPromises()
    app.router.back()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/contacts')
  })
  it('preserves filters and pagination when closing the reader', async () => {
    const app = await create('/mail/inbox')
    app.state.mailTab.value = 'unread'
    app.state.offset.value = 50
    await flushPromises()
    // The filter watcher resets paging; move to the next page after that refresh.
    app.state.offset.value = 50
    await app.state.read(1)
    await flushPromises()
    await app.state.closeMessage()
    await flushPromises()
    expect(app.state.mailTab.value).toBe('unread')
    expect(app.state.offset.value).toBe(50)
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
  })
  it('opens a deep message URL with its actual folder context', async () => {
    const app = await create('/mail/2')
    expect(app.state.folder.value).toBe('Archive/2025')
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/folder/Archive/2025')
  })
})
