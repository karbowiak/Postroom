// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import SegmentedControl from '../app/components/SegmentedControl.vue'

it('labels the group and requests a value change without overriding the supplied selection', async () => {
  const wrapper = mount(SegmentedControl, {
    props: {
      label: 'Calendar view',
      modelValue: 'day',
      items: [
        { value: 'day', label: 'Day' },
        { value: 'week', label: 'Week' },
      ],
    },
    global: { stubs: { UIcon: true } },
  })
  expect(wrapper.get('[role=group]').attributes('aria-label')).toBe('Calendar view')
  const [day, week] = wrapper.findAll('button')
  await week!.trigger('click')
  expect(wrapper.emitted('update:modelValue')).toEqual([['week']])
  expect(week!.attributes('type')).toBe('button')
  expect(day!.attributes('aria-pressed')).toBe('true')
})
