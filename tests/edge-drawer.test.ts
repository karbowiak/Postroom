// @vitest-environment happy-dom
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dragFrame, drawerEdge, settleOpen, useEdgeDrawer } from '../app/composables/useEdgeDrawer'

vi.mock('../app/composables/useNative', () => ({
  useNative: () => ({ touchMailSwipe: true, lightImpact: vi.fn() }),
}))

function touchEvent(type: string, x: number, y = 300, timeStamp = 0, target: EventTarget = document.body) {
  const point = { clientX: x, clientY: y, target }
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>
  Object.defineProperties(event, {
    touches: { value: type === 'touchend' ? [] : [point] },
    changedTouches: { value: [point] },
    timeStamp: { value: timeStamp },
  })
  target.dispatchEvent(event)
  return event
}

function mountDrawer(enabled = true) {
  const open = ref(false)
  let dragged = ref(false)
  const wrapper = mount(
    defineComponent({
      setup() {
        dragged = useEdgeDrawer(open, () => enabled).dragged
        return () => h('div')
      },
    }),
    { attachTo: document.body },
  )
  return { open, dragged: () => dragged.value, wrapper }
}

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('Edge drawer', () => {
  it('settles on distance, or on a fling in its direction', () => {
    expect(settleOpen(120, 0, true)).toBe(true)
    expect(settleOpen(60, 0, true)).toBe(false)
    expect(settleOpen(40, 0.6, true)).toBe(true)
    expect(settleOpen(200, -0.6, true)).toBe(false)
    expect(settleOpen(-60, 0, false)).toBe(true)
    expect(settleOpen(-120, 0, false)).toBe(false)
    expect(settleOpen(-20, -0.5, false)).toBe(false)
  })

  it('follows the finger without passing the open position', () => {
    expect(dragFrame(140, true)).toEqual({ x: 'min(0px, calc(-100% + 140px))', scrim: '0.500' })
    expect(dragFrame(-30, true).scrim).toBe('0.000')
    expect(dragFrame(-140, false)).toEqual({ x: '-140px', scrim: '0.500' })
    expect(dragFrame(40, false)).toEqual({ x: '0px', scrim: '1.000' })
  })

  it('opens from the left edge and closes when dragged back', async () => {
    vi.useFakeTimers()
    const drawer = mountDrawer()
    touchEvent('touchstart', 8, 300, 0)
    expect(touchEvent('touchmove', 30, 302, 16).defaultPrevented).toBe(true)
    expect(drawer.open.value).toBe(true)
    expect(drawer.dragged()).toBe(true)
    expect(document.documentElement.classList.contains('drawer-dragging')).toBe(true)
    touchEvent('touchmove', 160, 304, 200)
    expect(document.documentElement.style.getPropertyValue('--drawer-x')).toBe(
      'min(0px, calc(-100% + 152px))',
    )
    touchEvent('touchend', 160, 304, 210)
    vi.advanceTimersByTime(250)
    expect(drawer.open.value).toBe(true)
    expect(document.documentElement.classList.contains('drawer-dragging')).toBe(false)

    const panel = document.createElement('div')
    panel.className = 'workspace-navigation-drawer'
    document.body.append(panel)
    touchEvent('touchstart', 200, 300, 1000, panel)
    touchEvent('touchmove', 150, 300, 1016, panel)
    touchEvent('touchmove', 40, 300, 1100, panel)
    touchEvent('touchend', 40, 300, 1110, panel)
    vi.advanceTimersByTime(250)
    expect(drawer.open.value).toBe(false)
    await nextTick()
    vi.advanceTimersByTime(1)
    expect(drawer.dragged()).toBe(false)
    expect(document.documentElement.style.getPropertyValue('--drawer-x')).toBe('')
    drawer.wrapper.unmount()
  })

  it('leaves vertical scrolls, controls with their own swipe and open dialogs alone', () => {
    const drawer = mountDrawer()
    touchEvent('touchstart', 8, 300)
    expect(touchEvent('touchmove', 12, 360).defaultPrevented).toBe(false)
    touchEvent('touchmove', 80, 380)
    expect(drawer.open.value).toBe(false)
    touchEvent('touchend', 80, 380)

    const grid = document.createElement('div')
    grid.dataset.swipeExempt = ''
    document.body.append(grid)
    touchEvent('touchstart', drawerEdge + 20, 300, 0, grid)
    touchEvent('touchmove', 200, 300, 16, grid)
    expect(drawer.open.value).toBe(false)
    touchEvent('touchend', 200, 300, 32, grid)
    grid.remove()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    touchEvent('touchstart', 8, 300)
    touchEvent('touchmove', 200, 300)
    expect(drawer.open.value).toBe(false)
    drawer.wrapper.unmount()
  })

  it('stays off at desktop width and snaps back when the system takes the touch', () => {
    vi.useFakeTimers()
    const desktop = mountDrawer(false)
    touchEvent('touchstart', 8, 300)
    touchEvent('touchmove', 200, 300)
    expect(desktop.open.value).toBe(false)
    desktop.wrapper.unmount()

    const phone = mountDrawer()
    touchEvent('touchstart', 8, 300, 0)
    touchEvent('touchmove', 200, 300, 50)
    touchEvent('touchcancel', 200, 300, 60)
    vi.advanceTimersByTime(250)
    expect(phone.open.value).toBe(false)
    phone.wrapper.unmount()
  })

  it('leaves every rightward swipe on a mail row to the drawer', async () => {
    const { useMailRowSwipe } = await import('../app/composables/useMailRowSwipe')
    const act = vi.fn()
    const swipe = useMailRowSwipe({ act, longPress: vi.fn() })
    const pointer = (x: number) =>
      ({ pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: x, clientY: 300 }) as PointerEvent
    swipe.begin(pointer(drawerEdge - 4), 7)
    swipe.move(pointer(200))
    swipe.finish(pointer(200))
    expect(act).not.toHaveBeenCalled()
    swipe.begin(pointer(300), 7)
    swipe.move(pointer(60))
    swipe.finish(pointer(60))
    expect(act).toHaveBeenCalledExactlyOnceWith('junk', 7)
  })
})
