// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

const startAtLogin = vi.hoisted(() => ({
  value: null as null | { get: () => Promise<boolean>; set: (on: boolean) => Promise<boolean> },
}))
vi.mock('../app/composables/useNative', () => ({ useNative: () => ({ startAtLogin: startAtLogin.value }) }))

const { default: DesktopStartupSettings } = await import('../app/components/DesktopStartupSettings.vue')

const USwitch = defineComponent({
  props: ['modelValue'],
  emits: ['update:modelValue'],
  setup:
    (props, { emit, attrs }) =>
    () =>
      h('button', {
        role: 'switch',
        'aria-checked': String(props.modelValue),
        'aria-label': attrs['aria-label'],
        onClick: () => emit('update:modelValue', !props.modelValue),
      }),
})
const mountSettings = () => mount(DesktopStartupSettings, { global: { stubs: { USwitch } } })

describe('DesktopStartupSettings', () => {
  beforeEach(() => (startAtLogin.value = null))

  it('stays hidden outside the desktop app', async () => {
    const settings = mountSettings()
    await flushPromises()
    expect(settings.text()).toBe('')
  })

  it('stays hidden in a desktop app that cannot answer', async () => {
    startAtLogin.value = { get: () => Promise.reject(new Error('unknown command')), set: vi.fn() }
    const settings = mountSettings()
    await flushPromises()
    expect(settings.find('[role="switch"]').exists()).toBe(false)
  })

  it('reads and changes the login item', async () => {
    const set = vi.fn((on: boolean) => Promise.resolve(on))
    startAtLogin.value = { get: () => Promise.resolve(false), set }
    const settings = mountSettings()
    await flushPromises()
    const toggle = settings.get('[role="switch"]')
    expect(toggle.attributes('aria-checked')).toBe('false')
    await toggle.trigger('click')
    await flushPromises()
    expect(set).toHaveBeenCalledWith(true)
    expect(settings.get('[role="switch"]').attributes('aria-checked')).toBe('true')
  })
})
