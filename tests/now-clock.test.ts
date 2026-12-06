// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref, type Ref } from 'vue'
import { useNow } from '../app/composables/useNow'

const states = new Map<string, Ref<unknown>>()
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse('2026-12-06T10:00:00Z'))
  states.clear()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!states.has(key)) states.set(key, ref(init()))
    return states.get(key)
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function clock(intervalMs?: number, key?: string) {
  let now!: Ref<number>
  const wrapper = mount(
    defineComponent({
      setup() {
        now = useNow(intervalMs, key)
        return () => h('span', now.value)
      },
    }),
  )
  return { wrapper, now }
}

it('serializes the reference time and ticks at the requested interval', () => {
  const { wrapper, now } = clock(5_000, 'queue-clock')
  const start = Date.parse('2026-12-06T10:00:00Z')
  expect(now.value).toBe(start)
  expect(states.get('queue-clock')).toBe(now)
  vi.advanceTimersByTime(4_999)
  expect(now.value).toBe(start)
  vi.advanceTimersByTime(1)
  expect(now.value).toBe(start + 5_000)
  wrapper.unmount()
  vi.advanceTimersByTime(60_000)
  expect(now.value).toBe(start + 5_000)
})

it('ticks once a minute by default and pauses while the page is hidden', () => {
  const { wrapper, now } = clock()
  const start = Date.parse('2026-12-06T10:00:00Z')
  vi.advanceTimersByTime(60_000)
  expect(now.value).toBe(start + 60_000)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(180_000)
  expect(now.value).toBe(start + 60_000)
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  expect(now.value).toBe(start + 240_000)
  wrapper.unmount()
})
