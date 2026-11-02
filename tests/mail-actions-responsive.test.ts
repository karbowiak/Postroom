// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import * as vue from 'vue'
import MailActions from '../app/components/MailActions.vue'

afterEach(() => vi.unstubAllGlobals())
// Container queries choose between the inline actions and "More" by width, so the server can send
// the final layout; both are always rendered and the narrow-only ones are marked for CSS.
it('renders every action inline and keeps the folding ones reachable from More', async () => {
  for (const name of ['ref', 'computed'] as const) vi.stubGlobal(name, vue[name])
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
  const folding = wrapper.findAll('.mail-action-collapsible').map(node => node.attributes('aria-label'))
  expect(folding).toEqual([
    'Reply all',
    'Forward',
    'Junk',
    'Mark unread',
    'Flag',
    'Suggest labels with AI',
    'Inspect message',
  ])
  expect(wrapper.find('[aria-label="Reply"]').classes()).not.toContain('mail-action-collapsible')
  expect(wrapper.find('button[aria-label="More actions"]').classes()).toContain('mail-action-more')

  const entries = wrapper.findComponent(Menu).props('items').flat() as {
    label: string
    onSelect: () => void
  }[]
  expect(entries.map(item => item.label)).toEqual(folding)
  entries.find(item => item.label === 'Reply all')!.onSelect()
  expect(wrapper.emitted('compose')).toEqual([['reply-all']])
  entries.find(item => item.label === 'Mark unread')!.onSelect()
  expect(wrapper.emitted('action')).toEqual([['unread']])
})
