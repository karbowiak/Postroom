// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import MailMessageHeader from '../app/components/MailMessageHeader.vue'
import MailTagSheet from '../app/components/MailTagSheet.vue'
import type { MailTag } from '../shared/mail'

// The reader header looks up the sender's contact; no contact is found here.
vi.mock('../app/composables/useAccountQuery', () => ({ useAccountQuery: () => ({ data: ref(null) }) }))

const Drawer = defineComponent({
  props: ['open', 'title'],
  setup(props, { slots }) {
    return () => (props.open ? h('div', { role: 'dialog', 'aria-label': props.title }, slots.body?.()) : null)
  },
})
const Button = defineComponent({
  setup(_props, { attrs, slots }) {
    return () => h('button', attrs, slots.default?.())
  },
})
const stubs = { UDrawer: Drawer, UButton: Button, UIcon: true, NuxtLink: true, PersonAvatar: true }
const tag = (id: number, name: string, state: MailTag['state'], score: number | null = null): MailTag => ({
  id,
  name,
  color: 'blue',
  bundle: true,
  updated_at: 0,
  source: state === 'suggested' ? 'ai' : 'manual',
  state,
  model: null,
  score,
  reason: null,
})
const available = [
  { id: 1, name: 'Work', color: 'blue' },
  { id: 2, name: 'Finance', color: 'amber' },
  { id: 3, name: 'Travel', color: 'teal' },
]
const message = {
  id: 7,
  sender: 'Grace <grace@example.test>',
  subject: 'Review',
  recipients: 'you@example.test',
  date: '2026-12-06T12:00:00Z',
  folder: 'INBOX',
  tags: [tag(1, 'Work', 'accepted'), tag(2, 'Finance', 'suggested', 0.86)],
  serverKeywords: [],
}
let wrapper: VueWrapper
afterEach(() => wrapper?.unmount())

describe('Reader tag sheet', () => {
  it('opens from the phone chip row, which names the tags', async () => {
    wrapper = mount(MailMessageHeader, { props: { message, available }, global: { stubs } })
    const trigger = wrapper.get('.reader-tags-button')
    expect(trigger.attributes('aria-label')).toBe('Tags: Work, Finance (suggested). Edit tags')
    // The compact chips carry no buttons of their own.
    expect(trigger.findAll('button')).toHaveLength(0)
    await trigger.trigger('click')
    expect(wrapper.find('[role="dialog"][aria-label="Tags"]').exists()).toBe(true)
    await wrapper.get('[aria-label="Accept suggested tag Finance"]').trigger('click')
    expect(wrapper.emitted('review')).toEqual([[2, 'accept']])
  })

  it('accepts, rejects, removes and adds tags', async () => {
    wrapper = mount(MailTagSheet, { props: { open: true, tags: message.tags, available }, global: { stubs } })
    expect(wrapper.text()).toContain('86%')
    await wrapper.get('[aria-label="Dismiss suggested tag Finance"]').trigger('click')
    await wrapper.get('[aria-label="Remove Work"]').trigger('click')
    // Only tags the message lacks can be added.
    expect(wrapper.findAll('.tag-sheet-add').map(row => row.attributes('aria-label'))).toEqual(['Add Travel'])
    await wrapper.get('[aria-label="Add Travel"]').trigger('click')
    expect(wrapper.emitted('review')).toEqual([
      [2, 'reject'],
      [1, 'remove'],
      [3, 'apply'],
    ])
  })

  it('offers Add a tag when the message has none, and no sheet without the tag list', () => {
    wrapper = mount(MailMessageHeader, {
      props: { message: { ...message, tags: [] }, available },
      global: { stubs },
    })
    expect(wrapper.get('.reader-tags-button').attributes('aria-label')).toBe('Add a tag')
    wrapper.unmount()
    wrapper = mount(MailMessageHeader, { props: { message }, global: { stubs } })
    expect(wrapper.find('.reader-tags-button').exists()).toBe(false)
  })
})
