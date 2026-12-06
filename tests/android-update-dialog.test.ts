// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import NativeUpdateDialog from '../app/components/NativeUpdateDialog.vue'
import type { UpdateProgress } from '../app/utils/native/update-release'

const { updates, toast, request, openExternal } = vi.hoisted(() => ({
  updates: { check: vi.fn(), install: vi.fn(), skip: vi.fn() },
  toast: vi.fn(),
  request: vi.fn(),
  openExternal: vi.fn(),
}))
vi.mock('../app/composables/useNative', () => ({
  useNative: () => ({ updates, openExternal }),
  useNativeUpdateRequest: request,
}))

const release = {
  tag: 'v1.2.3',
  version: '1.2.3',
  notes: '### Fixed\n- <img src=x onerror=alert(1)>',
}
const manualCheck = ref(0)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('useToast', () => ({ add: toast }))
  request.mockReturnValue(manualCheck)
  updates.check.mockResolvedValue({ release, skipped: false })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function dialog() {
  const wrapper = mount(NativeUpdateDialog, {
    global: {
      stubs: {
        PostroomModal: {
          props: ['open', 'title'],
          template:
            '<section v-if="open"><h1>{{ title }}</h1><slot name="body" /><slot name="footer" /></section>',
        },
        UProgress: { props: ['modelValue'], template: '<progress :value="modelValue" max="100" />' },
        UButton: { template: '<button><slot /></button>' },
      },
    },
  })
  await flushPromises()
  return wrapper
}

it('shows safe notes, starts only on confirmation, and displays progress until handoff', async () => {
  let finish: (value: string) => void = () => {}
  updates.install.mockImplementation((_release, onProgress: (progress: UpdateProgress) => void) => {
    onProgress({ stage: 'downloading', percent: 42 })
    return new Promise<string>(resolve => {
      finish = resolve
    })
  })
  const wrapper = await dialog()
  try {
    expect(wrapper.get('h1').text()).toBe('Postroom 1.2.3 is available')
    expect(wrapper.text()).toContain('<img src=x onerror=alert(1)>')
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.get('a').attributes()).toMatchObject({
      href: 'https://github.com/karbowiak/Postroom/releases/tag/v1.2.3',
      target: '_blank',
      rel: 'noopener noreferrer',
    })
    expect(updates.install).not.toHaveBeenCalled()
    await wrapper.findAll('button')[2]!.trigger('click')
    expect(updates.install).toHaveBeenCalledExactlyOnceWith(release, expect.any(Function))
    expect(wrapper.get('progress').attributes('value')).toBe('42')
    expect(wrapper.get('[role="status"]').text()).toBe('Downloading the update…')
    expect(wrapper.findAll('button').every(button => 'disabled' in button.attributes())).toBe(true)
    finish('browser')
    await flushPromises()
    expect(wrapper.find('h1').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('keeps Later session-only and saves only the skipped version', async () => {
  const wrapper = await dialog()
  try {
    await wrapper.findAll('button')[1]!.trigger('click')
    expect(wrapper.find('h1').exists()).toBe(false)
    expect(updates.skip).not.toHaveBeenCalled()
    manualCheck.value++
    await flushPromises()
    await wrapper.findAll('button')[0]!.trigger('click')
    await flushPromises()
    expect(updates.skip).toHaveBeenCalledExactlyOnceWith(release)
    expect(wrapper.find('h1').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('hides a skipped release on launch and shows it on an explicit check', async () => {
  updates.check.mockResolvedValue({ release, skipped: true })
  const wrapper = await dialog()
  try {
    expect(wrapper.find('h1').exists()).toBe(false)
    manualCheck.value++
    await flushPromises()
    expect(wrapper.get('h1').text()).toBe('Postroom 1.2.3 is available')
  } finally {
    wrapper.unmount()
  }
})

it('offers the releases page when an explicit check fails', async () => {
  updates.check.mockRejectedValue(new Error('offline'))
  const wrapper = await dialog()
  try {
    expect(toast).not.toHaveBeenCalled()
    manualCheck.value++
    await nextTick()
    await flushPromises()
    expect(toast.mock.calls[0]?.[0].title).toBe('Could not check for updates')
    toast.mock.calls[0]?.[0].actions[0].onClick()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/karbowiak/Postroom/releases/tag/app-latest')
  } finally {
    wrapper.unmount()
  }
})
