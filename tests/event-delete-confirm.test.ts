// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { expect, it } from 'vitest'
import EventDeleteConfirm from '../app/components/EventDeleteConfirm.vue'

it('waits for confirmation, preserves the recurrence choice, and can cancel', async () => {
  const wrapper = mount(EventDeleteConfirm, {
    props: { recurring: true },
    slots: { trigger: ({ begin }: { begin: () => void }) => h('button', { onClick: begin }, 'Delete') },
    global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
  })
  await wrapper.get('button').trigger('click')
  expect(wrapper.emitted('delete')).toBeUndefined()
  const [one, series, cancel] = wrapper.findAll('button')
  await one!.trigger('click')
  await series!.trigger('click')
  expect(wrapper.emitted('delete')).toEqual([[true], [false]])
  await cancel!.trigger('click')
  expect(wrapper.emitted('cancel')).toHaveLength(1)
  expect(wrapper.text()).toBe('Delete')
})
