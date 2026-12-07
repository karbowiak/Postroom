// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import MailListEmpty from '../app/components/MailListEmpty.vue'

const Button = defineComponent({
  emits: ['click'],
  setup(_, { slots, emit }) {
    return () => h('button', { onClick: () => emit('click') }, slots.default?.())
  },
})
const stubs = { UButton: Button, UIcon: true }

describe('MailListEmpty', () => {
  it('marks inbox zero as a finished task, with no action to take', () => {
    const empty = mount(MailListEmpty, { props: { kind: 'inbox-zero' }, global: { stubs } })
    expect(empty.get('[role="status"] h2').text()).toBe("You're all caught up")
    expect(empty.find('button').exists()).toBe(false)
  })

  it('offers the whole folder when a filter hides everything', async () => {
    const empty = mount(MailListEmpty, { props: { kind: 'filter' }, global: { stubs } })
    expect(empty.get('h2').text()).toBe('Nothing matches this filter')
    await empty.get('button').trigger('click')
    expect(empty.emitted('showAll')).toHaveLength(1)
  })

  it('names the reason for an empty search, tag or folder', () => {
    const title = (kind: 'search' | 'tag' | 'folder') =>
      mount(MailListEmpty, { props: { kind }, global: { stubs } }).get('h2').text()
    expect(title('search')).toBe('No matches found')
    expect(title('tag')).toBe('No mail with this tag here')
    expect(title('folder')).toBe('This folder is empty')
  })
})
