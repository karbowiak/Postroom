// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from 'vue'

type TitleBar = 'macos' | 'windows' | 'linux' | null
const native = vi.hoisted(() => ({
  titleBar: null as 'macos' | 'windows' | 'linux' | null,
  windowControls: null as null | Record<string, ReturnType<typeof vi.fn>>,
}))
vi.mock('../app/composables/useNative', () => ({ useNative: () => native }))

const ClientOnly = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      slots.default?.(),
})

function shell(titleBar: TitleBar, maximized = false) {
  native.titleBar = titleBar
  native.windowControls = titleBar
    ? {
        minimize: vi.fn().mockResolvedValue(null),
        toggleMaximize: vi.fn().mockResolvedValue(null),
        close: vi.fn().mockResolvedValue(null),
        isMaximized: vi.fn().mockResolvedValue(maximized),
        isFullscreen: vi.fn().mockResolvedValue(false),
        startResizing: vi.fn().mockResolvedValue(null),
      }
    : null
}

async function titleBar(floating = false) {
  const { default: DesktopTitleBar } = await import('../app/components/DesktopTitleBar.vue')
  const wrapper = mount(DesktopTitleBar, {
    attachTo: document.body,
    props: { floating },
    global: { components: { ClientOnly }, stubs: { UIcon: true } },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  for (const [name, value] of Object.entries({ ref, computed, onMounted, onBeforeUnmount })) {
    vi.stubGlobal(name, value)
  }
})
afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('Desktop title bar', () => {
  it('stays empty in the browser and the Android app', async () => {
    shell(null)
    const wrapper = await titleBar()
    expect(wrapper.find('button').exists()).toBe(false)
    expect(wrapper.find('.window-resize').exists()).toBe(false)
    expect(wrapper.attributes('data-tauri-drag-region')).toBeUndefined()
    wrapper.unmount()
  })

  it('leaves the macOS window buttons to the system and drags from the floating strip', async () => {
    shell('macos')
    const wrapper = await titleBar(true)
    expect(wrapper.find('button').exists()).toBe(false)
    expect(wrapper.attributes('data-tauri-drag-region')).toBe('deep')
    expect(wrapper.classes()).toContain('floating')
    wrapper.unmount()
  })

  it('drops the traffic-light inset while the macOS window is full screen', async () => {
    shell('macos')
    const wrapper = await titleBar()
    const controls = native.windowControls!
    const root = document.documentElement
    expect(root.hasAttribute('data-full-screen')).toBe(false)
    controls.isFullscreen!.mockResolvedValue(true)
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(root.hasAttribute('data-full-screen')).toBe(true)
    // The exit animation's last resize still reports full screen; the trailing check sees the end.
    vi.useFakeTimers()
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(root.hasAttribute('data-full-screen')).toBe(true)
    controls.isFullscreen!.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(1000)
    vi.useRealTimers()
    await flushPromises()
    expect(root.hasAttribute('data-full-screen')).toBe(false)
    wrapper.unmount()
  })

  it('leaves the full-screen state alone outside macOS', async () => {
    shell('windows')
    const wrapper = await titleBar()
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(native.windowControls!.isFullscreen).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('draws Windows caption buttons that minimize, maximize, restore and close', async () => {
    shell('windows')
    const wrapper = await titleBar()
    const controls = native.windowControls!
    expect(wrapper.get('[role="group"]').attributes('aria-label')).toBe('Window')
    expect(wrapper.get('.window-controls').classes()).toContain('window-controls-windows')
    const labels = () => wrapper.findAll('button').map(button => button.attributes('aria-label'))
    expect(labels()).toEqual(['Minimize', 'Maximize', 'Close'])
    await wrapper.get('[aria-label="Minimize"]').trigger('click')
    expect(controls.minimize).toHaveBeenCalledOnce()
    controls.isMaximized!.mockResolvedValue(true)
    await wrapper.get('[aria-label="Maximize"]').trigger('click')
    await flushPromises()
    expect(controls.toggleMaximize).toHaveBeenCalledOnce()
    expect(labels()).toEqual(['Minimize', 'Restore', 'Close'])
    await wrapper.get('.window-close').trigger('click')
    expect(controls.close).toHaveBeenCalledOnce()
    expect(wrapper.find('.window-resize').exists()).toBe(false)
    wrapper.unmount()
  })

  it('draws Linux buttons and resize edges until the window is maximized', async () => {
    shell('linux')
    const wrapper = await titleBar()
    const controls = native.windowControls!
    expect(wrapper.get('.window-controls').classes()).toContain('window-controls-linux')
    expect(wrapper.findAll('button')).toHaveLength(3)
    expect(wrapper.findAll('.window-resize')).toHaveLength(8)
    await wrapper.get('.window-resize-north-west').trigger('pointerdown', { button: 0 })
    expect(controls.startResizing).toHaveBeenCalledWith('NorthWest')
    await wrapper.get('.window-resize-south').trigger('pointerdown', { button: 2 })
    expect(controls.startResizing).toHaveBeenCalledOnce()
    controls.isMaximized!.mockResolvedValue(true)
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(wrapper.find('.window-resize').exists()).toBe(false)
    expect(wrapper.get('.window-controls button:nth-child(2)').attributes('aria-label')).toBe('Restore')
    wrapper.unmount()
  })
})

describe('Desktop title bar marker', () => {
  beforeEach(() => {
    vi.resetModules()
    document.documentElement.removeAttribute('data-title-bar')
  })

  it('marks the document from the shell script before the page renders', async () => {
    const script = readFileSync('src-tauri/src/workspace.js', 'utf8').replace(
      '__POSTROOM_TITLE_BAR__',
      'windows',
    )
    const sandbox: { top?: object; postroomTitleBar?: string; addEventListener: () => void } = {
      addEventListener: vi.fn(),
    }
    sandbox.top = sandbox
    new Function('window', 'document', 'location', script)(sandbox, document, location)
    expect(document.documentElement.getAttribute('data-title-bar')).toBe('windows')
    expect(sandbox.postroomTitleBar).toBe('windows')
  })

  it('reads the title bar only from a desktop shell that sets a known marker', async () => {
    vi.stubGlobal('postroomDesktop', true)
    vi.stubGlobal('postroomTitleBar', 'linux')
    expect((await import('../app/utils/native/platform')).desktopTitleBar()).toBe('linux')
    vi.resetModules()
    vi.stubGlobal('postroomTitleBar', 'beos')
    expect((await import('../app/utils/native/platform')).desktopTitleBar()).toBeNull()
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.stubGlobal('postroomTitleBar', 'macos')
    expect((await import('../app/utils/native/platform')).desktopTitleBar()).toBeNull()
  })
})
