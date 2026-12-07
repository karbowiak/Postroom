// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, defineComponent, h, ref, watch } from 'vue'
import { createMemoryHistory, createRouter, RouterLink, useRoute } from 'vue-router'
import {
  DialogRoot,
  DialogTrigger,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from 'reka-ui'
import WorkspaceNavigation from '../app/components/WorkspaceNavigation.vue'
import MailFolderRail from '../app/components/MailFolderRail.vue'

const native = vi.hoisted(() => ({
  canChangeServerFromWorkspace: true,
  changeServer: vi.fn().mockResolvedValue(undefined),
  setEdgeSwipe: vi.fn(),
  updates: {},
}))
const updateRequest = ref(0)
vi.mock('../app/composables/useNative', () => ({
  useNative: () => native,
  useNativeUpdateRequest: () => updateRequest,
}))

// Keep the real accessible dialog and router behavior in this shell integration test.
const Slideover = defineComponent({
  props: ['open', 'title', 'description'],
  emits: ['update:open'],
  setup(props, { emit, slots }) {
    return () =>
      h(
        DialogRoot,
        { open: props.open, 'onUpdate:open': (value: boolean) => emit('update:open', value) },
        {
          default: () => [
            h(DialogTrigger, { asChild: true }, slots.default),
            h(DialogPortal, null, {
              default: () => [
                h(DialogOverlay),
                h(DialogContent, null, {
                  default: () => [
                    h(DialogTitle, null, () => props.title),
                    h(DialogDescription, null, () => props.description),
                    h(DialogClose, null, () => 'Close'),
                    slots.body?.(),
                    slots.footer?.(),
                  ],
                }),
              ],
            }),
          ],
        },
      )
  },
})
const Button = defineComponent({
  setup:
    (_, { attrs, slots }) =>
    () =>
      h('button', attrs, slots.default?.()),
})
afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('Adaptive workspace navigation', () => {
  it('keeps app links and closes the folder drawer even when choosing the current folder', async () => {
    for (const [name, value] of Object.entries({ ref, watch, useRoute })) vi.stubGlobal(name, value)
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:path(.*)*', component: { template: '<div />' } }],
    })
    await router.push('/mail/inbox')
    const primary = [
      { id: 'mail', label: 'Mail', icon: '', to: '/mail/bundle/3/inbox' },
      { id: 'calendar', label: 'Calendar', icon: '', to: '/calendar' },
      { id: 'contacts', label: 'Contacts', icon: '', to: '/contacts' },
    ]
    const wrapper = mount(WorkspaceNavigation, {
      attachTo: document.body,
      props: { active: 'mail', title: 'Inbox', primary, secondary: [] },
      slots: { folders: '<button data-folder-path="INBOX">Inbox folder</button>' },
      global: {
        plugins: [router],
        components: { NuxtLink: RouterLink },
        stubs: { USlideover: Slideover, UButton: Button, UIcon: true, UColorModeButton: true },
      },
    })
    // One set of app links in the top bar serves every width; phones show their icons only.
    expect(wrapper.findAll('.mobile-app-tabs')).toHaveLength(0)
    expect(wrapper.find('.primary-nav a').attributes('href')).toBe('/mail/bundle/3/inbox')
    expect(wrapper.find('.primary-nav [aria-current="page"] .primary-nav-label').text()).toBe('Mail')
    expect(wrapper.text()).not.toContain('Postroom')
    // The Android shell reserves the left edge only while an edge swipe can open the menu.
    expect(native.setEdgeSwipe).toHaveBeenLastCalledWith(true)
    await wrapper.get('.navigation-menu-trigger').trigger('click')
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(native.setEdgeSwipe).toHaveBeenLastCalledWith(false)
    ;(document.querySelector('[data-folder-path]') as HTMLButtonElement).click()
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await wrapper.get('.navigation-menu-trigger').trigger('click')
    await flushPromises()
    await router.push('/calendar')
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await wrapper.get('.navigation-menu-trigger').trigger('click')
    await flushPromises()
    const changeServer = [...document.querySelectorAll('button')].find(
      button => button.textContent === 'Change server',
    )
    expect(changeServer).toBeDefined()
    changeServer!.click()
    await flushPromises()
    expect(native.changeServer).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await wrapper.get('.navigation-menu-trigger').trigger('click')
    await flushPromises()
    const checkForUpdates = [...document.querySelectorAll('button')].find(
      button => button.textContent === 'Check for updates',
    )
    expect(checkForUpdates?.previousElementSibling?.textContent).toBe('Change server')
    checkForUpdates!.click()
    await flushPromises()
    expect(updateRequest.value).toBe(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await wrapper.setProps({ backLabel: 'Back to message list' })
    await wrapper.get('.mobile-reader-back').trigger('click')
    expect(wrapper.emitted('back')).toEqual([[]])
    wrapper.unmount()
  })
  it('keeps tablet shortcuts active for the current scope and opens the full tree', async () => {
    vi.stubGlobal('computed', computed)
    const wrapper = mount(MailFolderRail, {
      props: { folder: 'INBOX' },
      global: { stubs: { UButton: Button } },
    })
    expect(wrapper.get('[aria-current="page"]').attributes('aria-label')).toBe('Inbox')
    await wrapper.get('[aria-label="Show all folders"]').trigger('click')
    expect(wrapper.emitted('folders')).toEqual([[]])
    await wrapper.setProps({ collection: 'sent', folder: '' })
    expect(wrapper.get('[aria-current="page"]').attributes('aria-label')).toBe('Sent')
    await wrapper.get('[aria-label="Drafts"]').trigger('click')
    expect(wrapper.emitted('queue')).toEqual([['drafts']])
    wrapper.unmount()
  })
})
