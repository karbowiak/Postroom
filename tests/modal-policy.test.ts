// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import PostroomModal from '../app/components/PostroomModal.vue'
import ShortcutHelp from '../app/components/ShortcutHelp.vue'
import AttachmentPreview from '../app/components/AttachmentPreview.vue'
vi.mock('../app/composables/useModifierKey', () => ({ useModifierKey: () => ref('Ctrl') }))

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
  it('lets Spotlight close outside', async () => {
    const wrapper = mount(PostroomModal, {
      props: { open: true, closeOnOutside: true },
      global: { stubs: { UModal: Modal } },
    })
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Outside')!
      .trigger('click')
    expect(wrapper.emitted('update:open')).toEqual([[false]])
    wrapper.unmount()
  })
  it('blocks outside dismissal for Compose while keeping Escape available', async () => {
    const wrapper = mount(PostroomModal, {
      props: { open: true, closeOnOutside: false },
      global: { stubs: { UModal: Modal } },
    })
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Outside')!
      .trigger('click')
    expect(wrapper.emitted('update:open')).toBeUndefined()
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Escape')!
      .trigger('click')
    expect(wrapper.emitted('update:open')).toEqual([[false]])
    wrapper.unmount()
  })
})

it('gives shortcut help help content and Escape behavior', async () => {
  const wrapper = mount(ShortcutHelp, {
    props: { open: true },
    global: { components: { PostroomModal }, stubs: { UModal: Modal, UKbd: true } },
  })
  expect(wrapper.text()).toContain('Go to Inbox')
  await wrapper
    .findAll('button')
    .find(button => button.text() === 'Escape')!
    .trigger('click')
  expect(wrapper.emitted('update:open')).toEqual([[false]])
})

it('asks for the standard close button in dialogs without their own', () => {
  // PostroomModal casts an absent close prop to false, which would hide the button.
  const Captured = {
    props: ['close'],
    template: '<section :data-close="String(close)"><slot name="body" /></section>',
  }
  const global = { components: { PostroomModal }, stubs: { UModal: Captured, UKbd: true, UIcon: true } }
  const help = mount(ShortcutHelp, { props: { open: true }, global })
  const preview = mount(AttachmentPreview, { props: { open: true, file: null }, global })
  const bare = mount(PostroomModal, { props: { open: true }, global })
  expect(help.get('section').attributes('data-close')).toBe('true')
  expect(preview.get('section').attributes('data-close')).toBe('true')
  expect(bare.get('section').attributes('data-close')).toBe('false')
})
