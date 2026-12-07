// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PaneResizer from '../app/components/PaneResizer.vue'
import { clampPaneWidth, paneLimits } from '../app/composables/usePaneWidths'

function paneOf(width: number) {
  const pane = document.createElement('aside')
  Object.defineProperty(pane, 'offsetWidth', { value: width })
  pane.getBoundingClientRect = () => ({ width: width * 1.25 }) as DOMRect
  return pane
}

describe('pane widths', () => {
  it('keeps widths inside each pane limit', () => {
    expect(clampPaneWidth('sidebar', 10)).toBe(paneLimits.sidebar.min)
    expect(clampPaneWidth('list', 5000)).toBe(paneLimits.list.max)
    expect(clampPaneWidth('list', 420.6)).toBe(421)
  })
})

describe('PaneResizer', () => {
  it('resizes with the arrow keys and resets on double-click', async () => {
    const handle = mount(PaneResizer, { props: { pane: 'sidebar', label: 'Resize', target: paneOf(236) } })
    const separator = handle.get('[role="separator"]')
    expect(separator.attributes('aria-orientation')).toBe('vertical')
    await separator.trigger('keydown', { key: 'ArrowRight' })
    await separator.trigger('keydown', { key: 'Home' })
    expect(handle.emitted('resize')).toEqual([[252], [paneLimits.sidebar.min]])
    await separator.trigger('dblclick')
    expect(handle.emitted('reset')).toHaveLength(1)
  })

  it('turns a drag in screen pixels into CSS pixels under the interface zoom', async () => {
    const handle = mount(PaneResizer, { props: { pane: 'list', label: 'Resize', target: paneOf(400) } })
    const separator = handle.get('[role="separator"]')
    separator.element.setPointerCapture = () => {}
    await separator.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 500 })
    await separator.trigger('pointermove', { pointerId: 1, clientX: 600 })
    await separator.trigger('pointerup', { pointerId: 1, clientX: 600 })
    expect(handle.emitted('resize')).toEqual([[480]])
  })
})
