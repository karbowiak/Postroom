// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useAutoRead } from '../app/composables/useAutoRead'

let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
function reader() {
  const message = ref<{ id: number; flags: string[] } | null>({ id: 1, flags: [] })
  const ready = ref<number | null>(null)
  const delay = ref<number | null>(3)
  const enabled = ref(true)
  const mark = vi.fn(async () => {})
  let controls: ReturnType<typeof useAutoRead>
  wrapper = mount(
    defineComponent({
      setup() {
        controls = useAutoRead(message, ready, delay, enabled, mark)
        return () => h('div')
      },
    }),
  )
  return { message, ready, delay, enabled, mark, suppress: (id: number) => controls.suppress(id) }
}
describe('Automatic read state', () => {
  it('waits for rendered content and the configured delay', async () => {
    const state = reader()
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.mark).not.toHaveBeenCalled()
    state.ready.value = 1
    await nextTick()
    await vi.advanceTimersByTimeAsync(2999)
    expect(state.mark).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(state.mark).toHaveBeenCalledExactlyOnceWith(1)
  })
  it('cancels on navigation, hidden windows and an open composer', async () => {
    const state = reader()
    state.ready.value = 1
    await nextTick()
    await vi.advanceTimersByTimeAsync(2000)
    state.message.value = { id: 2, flags: [] }
    await nextTick()
    await vi.advanceTimersByTimeAsync(4000)
    expect(state.mark).not.toHaveBeenCalled()
    state.ready.value = 2
    await nextTick()
    vi.mocked(document.hasFocus).mockReturnValue(false)
    window.dispatchEvent(new Event('blur'))
    await vi.advanceTimersByTimeAsync(4000)
    expect(state.mark).not.toHaveBeenCalled()
    vi.mocked(document.hasFocus).mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(1000)
    state.enabled.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(4000)
    expect(state.mark).not.toHaveBeenCalled()
    state.enabled.value = true
    await nextTick()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(4000)
    expect(state.mark).not.toHaveBeenCalled()
  })
  it('keeps manually unread mail unread until reopened', async () => {
    const state = reader()
    state.ready.value = 1
    await nextTick()
    state.suppress(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.mark).not.toHaveBeenCalled()
    state.message.value = null
    await nextTick()
    state.message.value = { id: 1, flags: [] }
    await nextTick()
    await vi.advanceTimersByTimeAsync(3000)
    expect(state.mark).toHaveBeenCalledExactlyOnceWith(1)
  })
  it('keeps counting while focus moves into the sandboxed mail frame', async () => {
    const state = reader()
    state.ready.value = 1
    await nextTick()
    window.dispatchEvent(new Event('blur'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(state.mark).toHaveBeenCalledExactlyOnceWith(1)
  })
  it('honors never and immediate settings and ignores already-read mail', async () => {
    const state = reader()
    state.delay.value = null
    state.ready.value = 1
    await nextTick()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(state.mark).not.toHaveBeenCalled()
    state.delay.value = 0
    await nextTick()
    await vi.advanceTimersByTimeAsync(1)
    expect(state.mark).toHaveBeenCalledTimes(1)
    state.mark.mockClear()
    state.message.value = { id: 2, flags: ['\\Seen'] }
    state.ready.value = 2
    await nextTick()
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.mark).not.toHaveBeenCalled()
  })
})
