// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useVisibleInterval } from '../app/composables/useVisibleInterval'

let wrapper: VueWrapper | undefined
let visible = true
beforeEach(() => {
  visible = true
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (visible ? 'visible' : 'hidden'))
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
describe('Background display polling', () => {
  it('pauses while hidden, catches up once on return and removes listeners on unmount', async () => {
    const callback = vi.fn()
    wrapper = mount(
      defineComponent({
        setup() {
          useVisibleInterval(callback, 1000)
          return () => h('div')
        },
      }),
    )
    expect(callback).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(callback).toHaveBeenCalledTimes(2)
    visible = false
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(10000)
    expect(callback).toHaveBeenCalledTimes(2)
    visible = true
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pageshow'))
    expect(callback).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(callback).toHaveBeenCalledTimes(4)
    wrapper.unmount()
    wrapper = undefined
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(callback).toHaveBeenCalledTimes(4)
  })
})
