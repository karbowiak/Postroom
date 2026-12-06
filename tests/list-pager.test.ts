// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import ListPager from '../app/components/ListPager.vue'

it('formats the total, clamps the final range and preserves accessible controls', async () => {
  const wrapper = mount(ListPager, {
    props: { offset: 1000, total: 1023, hasNext: false },
    global: { stubs: { UButton: { template: '<button />' } } },
  })
  expect(wrapper.text()).toBe('1001–1023 of 1,023')
  await wrapper.get('[aria-label="Previous page"]').trigger('click')
  expect(wrapper.emitted('previous')).toHaveLength(1)
  expect(wrapper.get('[aria-label="Next page"]').attributes('disabled')).toBeDefined()
  await wrapper.setProps({ offset: 0, pageSize: 10, hasNext: true, nextLabel: 'Next messages' })
  expect(wrapper.text()).toBe('1–10 of 1,023')
  await wrapper.get('[aria-label="Next messages"]').trigger('click')
  expect(wrapper.emitted('next')).toHaveLength(1)
  await wrapper.setProps({ disabled: true })
  expect(wrapper.findAll('button:disabled')).toHaveLength(2)
})
