// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import * as vue from 'vue'
import MailActions from '../app/components/MailActions.vue'

afterEach(() => vi.unstubAllGlobals())
it('retains all actions in a narrow reader and restores the full toolbar when widened', async () => {
  for (const name of ['ref', 'computed', 'onMounted', 'onBeforeUnmount', 'useTemplateRef'] as const) {
    vi.stubGlobal(name, vue[name])
  }
  let resize: (entries: { contentRect: { width: number } }[]) => void = () => {}
  const disconnect = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: typeof resize) {
        resize = callback
      }
      observe() {
        resize([{ contentRect: { width: 290 } }])
      }
      disconnect = disconnect
    },
  )
  const Button = vue.defineComponent({
    setup:
      (_, { attrs, slots }) =>
      () =>
        vue.h('button', attrs, slots.default?.()),
  })
  const Menu = vue.defineComponent({
    props: ['items'],
    setup:
      (_, { slots }) =>
      () =>
        vue.h('div', slots.default?.()),
  })
  const wrapper = mount(MailActions, {
    props: { messageIds: [42], flags: ['\\Seen'], folder: 'INBOX', folders: [], tags: [] },
    global: {
      stubs: { UButton: Button, UDropdownMenu: Menu, UPopover: true, USelect: true, MailTagMenu: true },
    },
  })
  await vue.nextTick()
  const menu = wrapper.findComponent(Menu)
  const entries = menu.props('items').flat() as { label: string; onSelect: () => void }[]
  expect(entries.map(item => item.label)).toEqual(
    expect.arrayContaining([
      'Reply all',
      'Forward',
      'Junk',
      'Mark unread',
      'Flag',
      'Suggest labels with AI',
      'Inspect message',
    ]),
  )
  expect(wrapper.findAll('[aria-label="Reply all"]')).toHaveLength(0)
  entries.find(item => item.label === 'Reply all')!.onSelect()
  expect(wrapper.emitted('compose')).toEqual([['reply-all']])
  entries.find(item => item.label === 'Mark unread')!.onSelect()
  expect(wrapper.emitted('action')).toEqual([['unread']])
  resize([{ contentRect: { width: 950 } }])
  await vue.nextTick()
  expect(wrapper.findAll('[aria-label="Reply all"]')).toHaveLength(1)
  expect(wrapper.classes()).toContain('labels-all')
  wrapper.unmount()
  expect(disconnect).toHaveBeenCalled()
})
