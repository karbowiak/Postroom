// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import MailListTools from '../app/components/MailListTools.vue'

const Button = defineComponent({
  props: ['icon', 'variant', 'color', 'size', 'trailingIcon'],
  setup(_, { attrs, slots }) {
    return () => h('button', attrs, slots.default?.())
  },
})
const stubs = { UButton: Button, UDropdownMenu: { template: '<div><slot /></div>' }, UIcon: true }

it('names each list header button and offers a one-button view switch', async () => {
  const wrapper = mount(MailListTools, {
    props: { tags: [], reviewCount: 3, reviewActive: false, view: 'cards', compact: true },
    global: { stubs },
  })
  expect(wrapper.find('[title="Filter by tag"]').exists()).toBe(true)
  expect(wrapper.find('[title="Needs review, 3 messages"]').exists()).toBe(true)
  await wrapper.get('[title="Inbox view: Cards. Switch to Classic"]').trigger('click')
  expect(wrapper.emitted('view')).toEqual([['classic']])
  await wrapper.setProps({ compact: false })
  expect(wrapper.find('.mail-view-toggle').exists()).toBe(false)
  expect(wrapper.find('[role="group"]').exists()).toBe(true)
})
