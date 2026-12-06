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
    data: () => ({ open: false }),
    template:
      '<div><span @click="open = !open"><slot /></span><div v-if="open" role="menu"><button v-for="item in items.flat()" :key="item.label" role="menuitem" @click="item.onSelect()">{{item.label}}</button></div></div>',
  })
  const wrapper = mount(MailActions, {
    props: { messageIds: [42], flags: ['\\Seen'], folder: 'INBOX', targets: [], tags: [] },
    global: {
      stubs: {
        UButton: Button,
        UDropdownMenu: Menu,
        UPopover: true,
        USelectMenu: true,
        UFormField: true,
        MailTagMenu: true,
      },
    },
  })
  await wrapper.get('button[aria-label="Reply"]').trigger('click')
  expect(wrapper.emitted('compose')).toEqual([['reply']])
  await wrapper.get('button[aria-label="More actions"]').trigger('click')
  for (const [label, event, ...args] of [
    ['Reply all', 'compose', 'reply-all'],
    ['Forward', 'compose', 'forward'],
    ['Junk', 'action', 'junk', [42], undefined, undefined],
    ['Mark unread', 'action', 'unread', [42], undefined, undefined],
    ['Flag', 'action', 'flag', [42], undefined, undefined],
    ['Suggest tags with AI', 'suggest'],
    ['Inspect message', 'inspect'],
  ] as const) {
    expect(wrapper.find('button[aria-label="' + label + '"]').exists()).toBe(true)
    const item = wrapper.findAll('[role=menuitem]').find(button => button.text() === label)!
    await item.trigger('click')
    expect(wrapper.emitted(event)?.at(-1)).toEqual(args)
  }
})
