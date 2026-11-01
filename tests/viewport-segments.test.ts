// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref, nextTick } from 'vue'
import { paneSegments, type ViewportSegment } from '../app/utils/viewport-segments'
import { useViewportSegments } from '../app/composables/useViewportSegments'

const box = {
  left: 0,
  top: 100,
  width: 1114,
  height: 700,
  paddingLeft: 10,
  paddingRight: 10,
  paddingTop: 10,
  paddingBottom: 10,
  gap: 12,
}
const book = [
  { left: 0, top: 0, width: 540, height: 900 },
  { left: 574, top: 0, width: 540, height: 900 },
]

describe('Foldable pane geometry', () => {
  it('leaves a hinge and gutters between panes in viewport order', () => {
    expect(paneSegments([...book].reverse(), box)).toEqual({
      direction: 'horizontal',
      firstSize: 524,
      gap: 46,
    })
  })
  it('accounts for the header when a device is folded horizontally', () => {
    const segments = [
      { left: 0, top: 0, width: 700, height: 540 },
      { left: 0, top: 574, width: 700, height: 540 },
    ]
    expect(paneSegments(segments, { ...box, width: 700, height: 1014 })).toEqual({
      direction: 'vertical',
      firstSize: 424,
      gap: 46,
    })
  })
  it('maps physical coordinates into a zoomed app and ignores a non-spanning container', () => {
    expect(paneSegments(book, { ...box, scale: 2 })).toEqual({
      direction: 'horizontal',
      firstSize: 254,
      gap: 29,
    })
    expect(paneSegments(book, { ...box, left: 600, width: 500 })).toBeNull()
    expect(paneSegments(book, { ...box, width: 500 })).toBeNull()
  })
  it('falls back to ordinary responsive CSS on unsupported or ambiguous layouts', () => {
    expect(paneSegments([], box)).toBeNull()
    expect(paneSegments(book.slice(0, 1), box)).toBeNull()
    expect(paneSegments([...book, book[0]!], box)).toBeNull()
    expect(paneSegments([book[0]!, { ...book[1]!, left: 500 }], box)).toBeNull()
    expect(paneSegments(book, { ...box, width: NaN })).toBeNull()
  })
})

afterEach(() => vi.unstubAllGlobals())
it('updates the same panes on fold/unfold and removes observers on unmount', async () => {
  const viewport: { segments: ViewportSegment[] } = { segments: [] }
  Object.defineProperty(window, 'viewport', { configurable: true, value: viewport })
  const disconnect = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect = disconnect
    },
  )
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement | null>(null)
        useViewportSegments(root)
        return () => h('div', { ref: root }, [h('input', { value: 'Keep this state' })])
      },
    }),
  )
  const element = wrapper.element as HTMLElement
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
    ...box,
    right: 1114,
    bottom: 800,
    x: 0,
    y: 100,
    toJSON: () => ({}),
  })
  Object.defineProperty(element, 'offsetWidth', { value: 1114 })
  element.style.setProperty('--pane-gap', '12px')
  const input = wrapper.get('input').element
  viewport.segments = book
  window.dispatchEvent(new Event('resize'))
  await nextTick()
  expect(element.dataset.viewportSegments).toBe('horizontal')
  expect(element.style.getPropertyValue('--segment-first-size')).toBe('534px')
  viewport.segments = []
  window.dispatchEvent(new Event('resize'))
  await nextTick()
  expect(element.dataset.viewportSegments).toBeUndefined()
  expect(element.style.getPropertyValue('--segment-first-size')).toBe('')
  expect(wrapper.get('input').element).toBe(input)
  wrapper.unmount()
  expect(disconnect).toHaveBeenCalled()
  delete (window as Window & { viewport?: unknown }).viewport
})
