// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import MailRecipients from '../app/components/MailRecipients.vue'
describe('Compose recipients', () => {
  it('keeps unfinished addresses in the draft model and commits recipient chips on Enter', async () => {
    const wrapper = mount(MailRecipients, {
      props: { id: 'to', modelValue: 'alex@example.test' },
      global: { stubs: { UIcon: true } },
    })
    await wrapper.get('input').setValue('sam@')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['alex@example.test, sam@'])
    await wrapper.get('input').trigger('keydown', { key: 'Enter' })
    expect(wrapper.findAll('.composer-recipient').map(chip => chip.text())).toEqual([
      'alex@example.test',
      'sam@',
    ])
    await wrapper.get('[aria-label="Remove alex@example.test"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['sam@'])
    await wrapper.setProps({ modelValue: 'new@example.test' })
    expect(wrapper.findAll('.composer-recipient').map(chip => chip.text())).toEqual(['new@example.test'])
    wrapper.unmount()
  })
  it('accepts pasted recipient lists and lets Backspace edit the last chip', async () => {
    const wrapper = mount(MailRecipients, {
      props: { id: 'to', modelValue: '' },
      global: { stubs: { UIcon: true } },
    })
    await wrapper.get('input').setValue('first@example.test; second@example.test')
    await wrapper.get('input').trigger('blur')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['first@example.test, second@example.test'])
    await wrapper.get('input').trigger('keydown', { key: 'Backspace' })
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('second@example.test')
    wrapper.unmount()
  })
})
