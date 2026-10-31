// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import PostroomModal from '../app/components/PostroomModal.vue'
const Modal = defineComponent({
  props: ['open', 'content', 'ui'],
  emits: ['update:open'],
  setup(props, { emit, slots }) {
    return () =>
      h('section', [
        h(
          'button',
          {
            onClick: () => {
              const event = new Event('outside', { cancelable: true })
              props.content?.onInteractOutside(event)
              if (!event.defaultPrevented) emit('update:open', false)
            },
          },
          'Outside',
        ),
        h('button', { onClick: () => emit('update:open', false) }, 'Escape'),
        slots.body?.(),
      ])
  },
})
describe('Shared modal dismissal', () => {
  it('lets Spotlight close outside and retains its shared backdrop', async () => {
    const wrapper = mount(PostroomModal, {
      props: { open: true, closeOnOutside: true },
      global: { stubs: { UModal: Modal } },
    })
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('update:open')).toEqual([[false]])
    expect(wrapper.findComponent(Modal).props('ui').overlay).toContain('postroom-modal-backdrop')
    wrapper.unmount()
  })
  it('blocks outside dismissal for Compose while keeping Escape available', async () => {
    const wrapper = mount(PostroomModal, {
      props: { open: true, closeOnOutside: false },
      global: { stubs: { UModal: Modal } },
    })
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('update:open')).toBeUndefined()
    await wrapper.findAll('button')[1]!.trigger('click')
    expect(wrapper.emitted('update:open')).toEqual([[false]])
    wrapper.unmount()
  })
})
