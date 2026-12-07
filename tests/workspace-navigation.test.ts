// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterView, useRoute, useRouter } from 'vue-router'
import { accountQueries } from './helpers/queries'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, Suspense, watch } from 'vue'
import { useWorkspace } from '../app/composables/useWorkspace'
import { useWorkspaceStore } from '../app/stores/workspace'
import MailActions from '../app/components/MailActions.vue'
import type { MailActionChange } from '../shared/mail'

let wrapper: VueWrapper
type FixtureMessage = { id: number; subject: string; folder: string; flags: string[]; tags?: number[] }
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
})
type CardFixture = { grouped: Record<string, unknown>[]; members?: Record<string, unknown> }
async function create(path = '/contacts', initialMessages?: FixtureMessage[], cards?: CardFixture) {
  let workspace!: Awaited<ReturnType<typeof useWorkspace>>
  const live = { state: { socketState: 'live' }, pause: vi.fn(), resume: vi.fn() }
  const indexed = initialMessages || [{ id: 1, subject: 'Message', folder: 'INBOX', flags: [], tags: [3] }]
  const request = vi.fn(async (url: string, _options?: Record<string, unknown>) => {
    if (url === '/api/status') {
      return {
        mail: { messages: 1, remoteMessages: 1, mailboxes: [], live: { state: 'live', idling: true } },
        runs: [],
      }
    }
    if (url === '/api/tags') {
      return {
        tags: [
          { id: 3, name: 'Newsletters', color: 'violet', bundle: true, count: 99 },
          { id: 4, name: 'Work', color: 'blue', bundle: true, count: 99 },
        ],
      }
    }
    if (url === '/api/mail/bundles') {
      const query = _options?.query as { folder?: string; collection?: string }
      return {
        counts: [{ id: 3, count: query.collection === 'trash' ? 1 : query.folder === 'INBOX' ? 2 : 0 }],
      }
    }
    if (url === '/api/settings/mail/view') {
      return cards ? { choice: null, view: 'cards' } : { choice: null, view: 'classic' }
    }
    if (url === '/api/mail/grouped') {
      const cursor = (_options?.query as { cursor?: string } | undefined)?.cursor
      return cards?.grouped[cursor ? Number(cursor) : 0] ?? {}
    }
    if (url === '/api/mail/grouped/members') return cards?.members ?? {}
    if (url.startsWith('/api/mail/')) {
      return (
        indexed.find(row => row.id === Number(url.split('/').at(-1))) || {
          id: 2,
          subject: 'Archived',
          folder: 'Archive/2025',
        }
      )
    }
    if (url === '/api/mail') {
      const query = _options?.query as { folder?: string; tagId?: number; offset?: number } | undefined
      const matches = indexed.filter(
        row =>
          (!query?.folder || query.folder === row.folder) &&
          (!query?.tagId || row.tags?.includes(query.tagId)),
      )
      const offset = query?.offset || 0
      return {
        messages: matches.slice(offset, offset + 50).map(row => ({ ...row })),
        total: matches.length,
        nextOffset: offset + 50 < matches.length ? offset + 50 : null,
      }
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
    useLiveUpdates: () => live,
    useAsyncData: async <T>(_key: string, fn: () => Promise<T>) => ({
      data: ref(await fn()),
      error: ref(null),
    }),
  })) {
    if (value) vi.stubGlobal(key, value)
  }
  const { plugins } = accountQueries({}, request, 'test-user')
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
    { global: { plugins: [...plugins, router] } },
  )
  await flushPromises()
  return {
    live,
    router,
    request,
    deliver(row: FixtureMessage) {
      indexed.unshift(row)
    },
    moveMessageTo(folder: string, id = 1) {
      indexed.find(row => row.id === id)!.folder = folder
    },
    get state() {
      return workspace
    },
  }
}
describe('Workspace navigation and history', () => {
  it('closes the reader after moving the top message to another account with the same folder name', async () => {
    const app = await create('/mail/inbox', [
      { id: 1, subject: 'Moving', folder: 'INBOX', flags: [] },
      { id: 2, subject: 'Following', folder: 'INBOX', flags: [] },
    ])
    await app.state.read(1)
    await flushPromises()
    const reader = app.state.captureReader()
    // The unified Inbox can still contain the moved copy; it must not remain the active reader.
    await app.state.reconcileMailAction(
      {
        changes: [
          {
            id: 1,
            before: { folder: 'INBOX', flags: [], mailAccountId: 1 },
            after: { folder: 'INBOX', flags: [], mailAccountId: 2 },
          },
        ],
      },
      reader,
    )
    await flushPromises()
    expect(app.state.message.value).toBeNull()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
  })
  it('pauses recovery before signing out and resumes if the request fails', async () => {
    const app = await create('/mail/inbox')
    app.request.mockImplementationOnce(async () => {
      expect(app.live.pause).toHaveBeenCalledOnce()
      throw new Error('offline fixture')
    })
    await app.state.logout()
    expect(app.live.resume).toHaveBeenCalledOnce()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
  })
  it('preserves a combined collection when returning from a message', async () => {
    const app = await create('/mail/sent')
    expect(app.state.collection.value).toBe('sent')
    await app.state.read(1)
    await flushPromises()
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/sent')
    expect(app.state.collection.value).toBe('sent')
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { collection: 'sent' },
    })
  })
  it('treats draft previews as their own view rather than requesting an IMAP message', async () => {
    const app = await create('/mail/drafts/11111111-1111-4111-a111-111111111111')
    expect(app.state.queue.value).toBe('drafts')
    expect(app.state.message.value).toBeNull()
    expect(app.request.mock.calls.some(call => call[0] === '/api/mail')).toBe(false)
    await app.state.chooseFolder('INBOX')
    await flushPromises()
    app.router.back()
    await flushPromises()
    expect(app.state.queue.value).toBe('drafts')
  })
  it('toggles the active bundle off and restores the folder, search, filter and page', async () => {
    const app = await create('/mail/folder/Archive/2025?q=receipt&mode=hybrid')
    app.state.mailTab.value = 'unread'
    await flushPromises()
    app.state.offset.value = 50
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/folder/Archive/2025')
    expect(app.state.mailTab.value).toBe('unread')
    expect(app.state.offset.value).toBe(0)
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: 'Archive/2025', tagId: 3, query: 'receipt', mode: 'hybrid', unread: true },
    })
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
  it('keeps the bundle selected across folders, scopes its counts and clears it in the current mailbox', async () => {
    const app = await create('/mail/inbox')
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.state.collectionTitle.value).toBe('Inbox · Newsletters')
    expect(app.state.filterTags.value.find(tag => tag.id === 3)?.count).toBe(2)
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: 'INBOX', tagId: 3 },
    })
    await app.state.chooseCollection('trash')
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/deleted')
    expect(app.state.collection.value).toBe('trash')
    expect(app.state.collectionTitle.value).toBe('Deleted · Newsletters')
    expect(app.state.tagFilter.value).toBe(3)
    expect(app.state.filterTags.value.find(tag => tag.id === 3)?.count).toBe(1)
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: undefined, collection: 'trash', tagId: 3 },
    })
    await app.state.chooseBundle(3)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/deleted')
    expect(app.state.collection.value).toBe('trash')
    expect(app.state.tagFilter.value).toBeUndefined()
    app.router.back()
    await flushPromises()
    expect(app.state.tagFilter.value).toBe(3)
    expect(app.state.collection.value).toBe('trash')
    app.router.back()
    await flushPromises()
    expect(app.state.folder.value).toBe('INBOX')
    expect(app.state.tagFilter.value).toBe(3)
  })
  it('keeps the selected bundle when opening custom folders, All mail, and draft queues', async () => {
    const app = await create('/mail/bundle/3/inbox')
    await app.state.chooseFolder('Archive/2025')
    await flushPromises()
    expect(app.state.folder.value).toBe('Archive/2025')
    expect(app.state.tagFilter.value).toBe(3)
    await app.state.chooseFolder('')
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/all')
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: undefined, collection: undefined, tagId: 3 },
    })
    await app.state.chooseQueue('drafts')
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/drafts')
    expect(app.state.tagFilter.value).toBe(3)
    await app.state.chooseFolder('INBOX')
    await flushPromises()
    expect(app.state.tagFilter.value).toBe(3)
  })
  it('restores both mailbox and bundle from a directly opened URL', async () => {
    const app = await create('/mail/bundle/3/deleted')
    expect(app.state.collection.value).toBe('trash')
    expect(app.state.tagFilter.value).toBe(3)
    await app.state.read(1)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/1')
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/deleted')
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
    expect(app.state.result.value?.messages).toHaveLength(1)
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

function moved(id = 1, folder = 'Deleted Items'): MailActionChange {
  return { id, before: { folder: 'INBOX', flags: [] }, after: { folder, flags: [] } }
}
function incoming(...subjects: string[]): FixtureMessage[] {
  return subjects.map((subject, index) => ({ id: index + 1, subject, folder: 'INBOX', flags: [], tags: [3] }))
}

describe('Reader after mail actions', () => {
  it.each([
    ['Trash', 'Deleted Items'],
    ['Junk', 'Junk Mail'],
    ['Archive', 'Archive'],
  ])('files the selected message with %s while its body is loading', async (label, destination) => {
    const rows = incoming('Earlier message', 'Loading message', 'Following message')
    const app = await create('/mail/inbox', rows)
    await app.state.read(1)
    await flushPromises()
    const body = Promise.withResolvers<FixtureMessage>()
    app.request.mockImplementationOnce(() => body.promise)
    await app.state.read(2)
    await flushPromises()

    expect(app.state.readerMessage.value?.subject).toBe('Loading message')
    expect(app.state.message.value).toBeNull()
    expect(app.state.tagTargets.value).toEqual([2])
    const signal = app.request.mock.calls.find(([url]) => url === '/api/mail/2')?.[1]?.signal
    expect(signal).toBeInstanceOf(AbortSignal)

    const onAction = vi.fn(async (_kind, ids: number[]) => {
      const reader = app.state.captureReader()
      const changes = ids.map(id => {
        app.moveMessageTo(destination, id)
        return moved(id, destination)
      })
      await app.state.reconcileMailAction({ changes }, reader)
    })
    const toolbar = mount(MailActions, {
      props: { messageIds: [app.state.readerMessage.value!.id], tags: [], targets: [], onAction },
      global: {
        stubs: {
          UButton: { template: '<button><slot /></button>' },
          UPopover: true,
          UDropdownMenu: true,
          MailTagMenu: true,
        },
      },
    })
    try {
      await toolbar.get(`button[aria-label="${label}"]`).trigger('click')
      expect(onAction).toHaveBeenCalledExactlyOnceWith(label.toLowerCase(), [2], undefined, undefined)
      await onAction.mock.results[0]?.value
    } finally {
      toolbar.unmount()
    }
    await flushPromises()
    expect(signal).toHaveProperty('aborted', true)
    expect(app.router.currentRoute.value.path).toBe('/mail/1')

    body.resolve(rows[1]!)
    await flushPromises()
    expect(app.state.message.value?.id).toBe(1)
    expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1, 3])
  })

  it.each([
    ['archive', 'Archive'],
    ['trash', 'Deleted Items'],
    ['junk', 'Junk Mail'],
    ['move', 'Projects/Postroom'],
  ])('closes the reader when filing the only message with %s', async (_action, destination) => {
    const app = await create('/mail/inbox')
    await app.state.read(1)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo(destination)
    await app.state.reconcileMailAction({ changes: [moved(1, destination)] }, reader)
    await flushPromises()
    expect(app.state.message.value).toBeNull()
    expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
    expect(app.state.result.value?.messages).toEqual([])
    app.router.back()
    await flushPromises()
    expect(app.router.currentRoute.value.path).not.toBe('/mail/1')
  })

  it.each(['Deleted Items', 'Junk Mail', 'Archive', 'Projects/Postroom'])(
    'opens the message above after filing to %s',
    async destination => {
      const app = await create('/mail/inbox', incoming('LinkedIn', 'Wolt', 'Receipt'))
      await app.state.read(2)
      await flushPromises()
      const reader = app.state.captureReader()
      app.moveMessageTo(destination, 2)
      await app.state.reconcileMailAction({ changes: [moved(2, destination)] }, reader)
      await flushPromises()
      expect(app.state.message.value?.subject).toBe('LinkedIn')
      expect(app.router.currentRoute.value.path).toBe('/mail/1')
      expect(app.state.folder.value).toBe('INBOX')
      expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1, 3])
      app.router.back()
      await flushPromises()
      expect(app.router.currentRoute.value.path).toBe('/mail/inbox')
    },
  )

  it('continues through consecutive filing actions without skipping a message', async () => {
    const app = await create('/mail/inbox', incoming('LinkedIn', 'Wolt', 'Receipt'))
    await app.state.read(3)
    await flushPromises()
    for (const id of [3, 2]) {
      const reader = app.state.captureReader()
      app.moveMessageTo('Archive', id)
      await app.state.reconcileMailAction({ changes: [moved(id, 'Archive')] }, reader)
      await flushPromises()
      expect(app.state.message.value?.id).toBe(id - 1)
    }
  })

  it('uses the previous remaining message at the end of the list', async () => {
    const app = await create('/mail/inbox', incoming('LinkedIn', 'Wolt', 'Receipt'))
    await app.state.read(3)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive', 3)
    await app.state.reconcileMailAction({ changes: [moved(3, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value?.subject).toBe('Wolt')
    expect(app.router.currentRoute.value.path).toBe('/mail/2')
  })

  it('skips other messages filed in the same bulk action', async () => {
    const app = await create('/mail/inbox', incoming('Previous', 'Also filed', 'LinkedIn', 'Wolt'))
    await app.state.read(3)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Deleted Items', 3)
    app.moveMessageTo('Deleted Items', 2)
    await app.state.reconcileMailAction({ changes: [moved(3), moved(2)] }, reader)
    await flushPromises()
    expect(app.state.message.value?.subject).toBe('Previous')
  })

  it('keeps the bundle and mailbox scope while advancing', async () => {
    const rows = incoming('LinkedIn', 'Wolt', 'Not a newsletter', 'Archived newsletter')
    rows[2]!.tags = []
    rows[3]!.folder = 'Archive'
    const app = await create('/mail/bundle/3/inbox', rows)
    await app.state.read(2)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Deleted Items', 2)
    await app.state.reconcileMailAction({ changes: [moved(2)] }, reader)
    await flushPromises()
    expect(app.state.message.value?.subject).toBe('LinkedIn')
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/1')
    expect(app.state.tagFilter.value).toBe(3)
    expect(app.state.folder.value).toBe('INBOX')
    expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1])
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/inbox')
  })

  it('advances using the original list even when a live refresh already removed the filed row', async () => {
    const app = await create('/mail/inbox', incoming('Previous', 'LinkedIn', 'Wolt'))
    await app.state.read(2)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive', 2)
    await app.state.refreshAnnotations()
    await app.state.reconcileMailAction({ changes: [moved(2, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value?.subject).toBe('Previous')
  })

  it('holds new mail from a live refresh while messages are selected', async () => {
    const app = await create('/mail/inbox', incoming('First', 'Second', 'Third'))
    app.state.selected.value = [1, 2]
    app.deliver({ id: 9, subject: 'Arrived', folder: 'INBOX', flags: [], tags: [3] })
    app.moveMessageTo('Archive', 2)
    await app.state.refreshAnnotations()
    expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1, 2, 3])
    expect(app.state.heldMessages.value).toBe(1)
    await app.state.showHeldMessages()
    expect(app.state.result.value?.messages.map(row => row.id)).toEqual([9, 1, 3])
    expect(app.state.selected.value).toEqual([1])
    expect(app.state.heldMessages.value).toBe(0)

    app.deliver({ id: 10, subject: 'Later', folder: 'INBOX', flags: [], tags: [3] })
    await app.state.refreshAnnotations()
    expect(app.state.heldMessages.value).toBe(1)
    app.state.selected.value = []
    await flushPromises()
    expect(app.state.result.value?.messages[0]?.id).toBe(10)
    // Without a selection a refresh applies at once.
    app.deliver({ id: 11, subject: 'Unselected', folder: 'INBOX', flags: [], tags: [3] })
    await app.state.refreshAnnotations()
    expect(app.state.result.value?.messages[0]?.id).toBe(11)
  })

  it('opens the message above when filing the last message on a page', async () => {
    const app = await create(
      '/mail/inbox',
      incoming(...Array.from({ length: 51 }, (_value, index) => `Message ${index + 1}`)),
    )
    await app.state.read(50)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive', 50)
    await app.state.reconcileMailAction({ changes: [moved(50, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value?.id).toBe(49)
    expect(app.state.offset.value).toBe(0)
  })

  it('backs up a page and closes the reader if filing its only message leaves that page empty', async () => {
    const app = await create(
      '/mail/inbox',
      incoming(...Array.from({ length: 51 }, (_value, index) => `Message ${index + 1}`)),
    )
    app.state.offset.value = 50
    await app.state.read(51)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive', 51)
    await app.state.reconcileMailAction({ changes: [moved(51, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value).toBeNull()
    expect(app.state.offset.value).toBe(0)
  })

  it('does not override navigation that happens during the list refresh', async () => {
    const app = await create('/mail/inbox', incoming('LinkedIn', 'Wolt', 'Receipt'))
    await app.state.read(1)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive')
    let resolve!: (rows: Awaited<ReturnType<typeof app.request>>) => void
    app.request.mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        }),
    )
    const action = app.state.reconcileMailAction({ changes: [moved(1, 'Archive')] }, reader)
    await app.state.read(3)
    await flushPromises()
    resolve({ messages: [], total: 0, nextOffset: null })
    await action
    await flushPromises()
    expect(app.state.message.value?.id).toBe(3)
    expect(app.router.currentRoute.value.path).toBe('/mail/3')
  })

  it('keeps the source search, filters and page when filing a message', async () => {
    const app = await create(
      '/mail/inbox?q=receipt&mode=hybrid',
      incoming(...Array.from({ length: 53 }, (_value, index) => `Receipt ${index + 1}`)),
    )
    app.state.mailTab.value = 'unread'
    await flushPromises()
    app.state.offset.value = 50
    await app.state.read(52)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive', 52)
    await app.state.reconcileMailAction({ changes: [moved(52, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value?.id).toBe(51)
    await app.state.closeMessage()
    await flushPromises()
    expect(app.router.currentRoute.value.fullPath).toBe('/mail/inbox?q=receipt&mode=hybrid')
    expect(app.state.mailTab.value).toBe('unread')
    expect(app.state.offset.value).toBe(50)
    expect(app.request.mock.calls.filter(call => call[0] === '/api/mail').at(-1)?.[1]).toMatchObject({
      query: { folder: 'INBOX', query: 'receipt', mode: 'hybrid', unread: true, offset: 50 },
    })
  })

  it('returns a filed message to its bundle rather than switching to its destination', async () => {
    const app = await create('/mail/bundle/3')
    await app.state.read(1)
    await flushPromises()
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive')
    await app.state.reconcileMailAction({ changes: [moved(1, 'Archive')] }, reader)
    await flushPromises()
    expect(app.state.message.value).toBeNull()
    expect(app.router.currentRoute.value.path).toBe('/mail/bundle/3/inbox')
    expect(app.state.tagFilter.value).toBe(3)
    expect(app.state.folder.value).toBe('INBOX')
  })

  it.each([
    ['no acknowledged change', []],
    ['a change to a different message', [moved(2)]],
    ['a no-op in the same folder', [moved(1, 'INBOX')]],
    [
      'read and flag changes',
      [
        {
          id: 1,
          before: { folder: 'INBOX', flags: [] },
          after: { folder: 'INBOX', flags: ['\\Seen', '\\Flagged'] },
        },
      ],
    ],
  ] satisfies [string, MailActionChange[]][])('leaves the reader open for %s', async (_reason, changes) => {
    const app = await create('/mail/1')
    await app.state.reconcileMailAction({ changes }, app.state.captureReader())
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/1')
    expect(app.state.message.value?.id).toBe(1)
  })

  it('clears only acknowledged selections when a bulk action partially succeeds', async () => {
    const app = await create('/mail/inbox')
    await app.state.read(1)
    await flushPromises()
    app.state.selected.value = [1, 2]
    await app.state.reconcileMailAction({ changes: [moved(2)] }, app.state.captureReader())
    await flushPromises()
    expect(app.state.message.value?.id).toBe(1)
    expect(app.state.selected.value).toEqual([1])
  })

  it('does not close a different message opened while the action was pending', async () => {
    const app = await create('/mail/1')
    const reader = app.state.captureReader()
    await app.state.read(2)
    await flushPromises()
    app.moveMessageTo('Archive')
    await app.state.reconcileMailAction({ changes: [moved(1, 'Archive')] }, reader)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/2')
    expect(app.state.message.value?.id).toBe(2)
  })

  it('does not close the same message explicitly reopened after navigation', async () => {
    const app = await create('/mail/1')
    const reader = app.state.captureReader()
    app.moveMessageTo('Archive')
    await app.state.chooseFolder('Archive')
    await flushPromises()
    await app.state.read(1)
    await flushPromises()
    await app.state.reconcileMailAction({ changes: [moved(1, 'Archive')] }, reader)
    await flushPromises()
    expect(app.router.currentRoute.value.path).toBe('/mail/1')
    expect(app.state.message.value?.id).toBe(1)
    expect(app.state.folder.value).toBe('Archive')
  })

  describe('card inbox', () => {
    const card = (id: number, unread = false) => ({
      id,
      mailAccountId: 1,
      date: `2026-12-06T0${id}:00:00.000Z`,
      sender: `Sender ${id} <s${id}@example.test>`,
      subject: `Subject ${id}`,
      snippet: 'Preview',
      unread,
      starred: false,
      hasAttachments: false,
      tags: [],
      tagCount: 0,
    })
    const bundle = {
      kind: 'bundle',
      tag: { id: 3, name: 'Newsletters', color: 'violet' },
      newest: { id: 5, mailAccountId: 1, date: '2026-12-06T05:00:00.000Z', sender: 'News', subject: 'Issue' },
      total: 2,
      unread: 1,
      starred: false,
    }
    const pages = [
      {
        days: [
          {
            day: '2026-12-06',
            continued: false,
            total: 3,
            unread: 1,
            rows: [bundle, { kind: 'message', message: card(1) }],
          },
        ],
        nextCursor: '1',
      },
      {
        days: [
          {
            day: '2026-12-06',
            continued: true,
            total: 3,
            unread: 1,
            rows: [{ kind: 'message', message: card(2) }],
          },
        ],
        nextCursor: null,
      },
    ]
    const members = { messages: [card(5, true), card(4)], nextCursor: null }

    it('loads the grouped Inbox and lists only single rows as messages', async () => {
      const app = await create('/mail/inbox', undefined, { grouped: pages, members })
      expect(app.state.cardsActive.value).toBe(true)
      expect(app.state.result.value?.grouped?.days[0]?.rows).toHaveLength(2)
      expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1])
      expect(app.request.mock.calls.some(call => call[0] === '/api/mail')).toBe(false)
    })

    it('adds expanded members to the visible messages in display order, without marking them read', async () => {
      const app = await create('/mail/inbox', undefined, { grouped: pages, members })
      await app.state.inboxBundles.toggle('2026-12-06', 3)
      await flushPromises()
      expect(app.state.result.value?.messages.map(row => row.id)).toEqual([5, 4, 1])
      expect(app.state.result.value?.messages[0]?.flags).toEqual([])
      expect(app.state.result.value?.messages[1]?.flags).toEqual(['\\Seen'])
      const expansion = app.request.mock.calls.find(call => call[0] === '/api/mail/grouped/members')
      expect(expansion?.[1]).toMatchObject({ query: { folder: 'INBOX', day: '2026-12-06', bundleTagId: 3 } })
      expect(app.request.mock.calls.some(call => call[0] === '/api/mail/actions')).toBe(false)
      await app.state.inboxBundles.toggle('2026-12-06', 3)
      await flushPromises()
      expect(app.state.result.value?.messages.map(row => row.id)).toEqual([1])
    })

    it('pages by server cursor and returns to the newer page', async () => {
      const app = await create('/mail/inbox', undefined, { grouped: pages, members })
      app.state.page(true)
      await flushPromises()
      expect(app.state.cardCursors.value).toEqual(['1'])
      expect(app.state.result.value?.grouped?.days[0]?.continued).toBe(true)
      app.state.page(false)
      await flushPromises()
      expect(app.state.cardCursors.value).toEqual([])
      expect(app.state.result.value?.grouped?.days[0]?.continued).toBe(false)
    })

    it('sends the list filter and tag filter with the grouped read', async () => {
      const app = await create('/mail/bundle/3/inbox', undefined, { grouped: pages, members })
      app.state.mailTab.value = 'unread'
      await flushPromises()
      expect(
        app.request.mock.calls.filter(call => call[0] === '/api/mail/grouped').at(-1)?.[1],
      ).toMatchObject({
        query: { folder: 'INBOX', unread: true, tagId: 3 },
      })
    })

    it('keeps Classic for other folders and for Needs review', async () => {
      const app = await create('/mail/review', undefined, { grouped: pages, members })
      expect(app.state.cardsActive.value).toBe(false)
      await app.state.chooseFolder('Archive')
      await flushPromises()
      expect(app.state.cardsActive.value).toBe(false)
    })
  })
})
