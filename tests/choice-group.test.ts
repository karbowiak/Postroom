// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import { RadioGroupItem } from 'reka-ui'
import ChoiceGroup from '../app/components/ChoiceGroup.vue'

it('moves both focus and selection with the arrow keys', async () => {
  const wrapper = mount(
    defineComponent({
      setup() {
        const value = ref('first')
        return () =>
          h(
            ChoiceGroup,
            {
              label: 'Choices',
              modelValue: value.value,
              'onUpdate:modelValue': next => (value.value = next),
            },
            () => ['first', 'second'].map(item => h(RadioGroupItem, { value: item, key: item }, () => item)),
          )
      },
    }),
    { attachTo: document.body },
  )
  try {
    const [first, second] = wrapper.findAll<HTMLButtonElement>('[role="radio"]')
    first!.element.focus()
    await nextTick()
    await first!.trigger('keydown', { key: 'ArrowRight' })
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(second!.element)
      expect(second!.attributes('aria-checked')).toBe('true')
      expect(first!.attributes('tabindex')).toBe('-1')
    })
    await second!.trigger('keyup', { key: 'ArrowRight' })
  } finally {
    wrapper.unmount()
  }
})
