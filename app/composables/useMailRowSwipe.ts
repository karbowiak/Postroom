import { shallowRef } from 'vue'
import { useNative } from './useNative'

export type RowSwipeAction = 'archive' | 'junk'

/** Swipe travel that arms Archive, and the longer travel that arms Junk instead. */
export const archiveDistance = 80
export const junkDistance = 190
const claimDistance = 10
const pressDelay = 450

/** The action a left swipe of `distance` px performs on release, if any. */
export function rowSwipeAction(distance: number): RowSwipeAction | undefined {
  if (distance >= junkDistance) return 'junk'
  return distance >= archiveDistance ? 'archive' : undefined
}

/**
 * Touch gestures on one mail row. A left swipe slides the row and shows what letting go does: past
 * the first stop it archives, past the second it moves the message to Junk, each step with a
 * haptic tick. A long-press selects the row. A swipe to the right is left to the navigation drawer.
 */
export function useMailRowSwipe(options: {
  act: (action: RowSwipeAction, id: number) => void
  longPress: (id: number) => void
}) {
  const native = useNative()
  const drag = shallowRef<{ id: number; x: number; action?: RowSwipeAction }>()
  let start: { x: number; y: number; pointer: number; id: number; claimed: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let suppressed: number | undefined
  let pressedAt = 0

  function stopTimer() {
    clearTimeout(timer)
    timer = undefined
  }
  function begin(event: PointerEvent, id: number) {
    suppressed = undefined
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    start = { x: event.clientX, y: event.clientY, pointer: event.pointerId, id, claimed: false }
    stopTimer()
    timer = setTimeout(() => {
      timer = undefined
      if (!start || start.claimed) return
      pressedAt = Date.now()
      suppressed = id
      start = undefined
      native.lightImpact()
      options.longPress(id)
    }, pressDelay)
  }
  function cancel() {
    stopTimer()
    start = undefined
    drag.value = undefined
  }
  function move(event: PointerEvent) {
    if (!start || start.pointer !== event.pointerId) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.hypot(dx, dy) > 8) stopTimer()
    if (!start.claimed) {
      if (Math.abs(dy) > claimDistance && Math.abs(dy) > Math.abs(dx)) return cancel()
      // A rightward swipe belongs to the drawer.
      if (dx > claimDistance) return cancel()
      if (Math.abs(dx) < claimDistance) return
      start.claimed = true
    }
    const x = Math.min(0, dx)
    const action = rowSwipeAction(-x)
    if (action !== drag.value?.action) native.lightImpact()
    drag.value = { id: start.id, x, action }
  }
  function finish(event: PointerEvent) {
    if (!start || start.pointer !== event.pointerId) return
    stopTimer()
    const current = start
    const released = drag.value
    start = undefined
    drag.value = undefined
    if (!current.claimed || !released) return
    suppressed = current.id
    if (released.action) options.act(released.action, current.id)
  }
  /** The row's horizontal offset in px while it is dragged. */
  function offset(id: number) {
    return drag.value?.id === id ? drag.value.x : 0
  }
  /** True when a click should be ignored because it ends a swipe or a long-press. */
  function suppressClick(event: MouseEvent, id: number) {
    if (event.detail === 0 || suppressed !== id) return false
    suppressed = undefined
    event.preventDefault()
    return true
  }
  /** A long-press also fires the browser's context menu; skip it. */
  function suppressMenu(event: Event) {
    if (Date.now() - pressedAt > 1000) return false
    event.preventDefault()
    return true
  }
  return { drag, begin, move, finish, cancel, offset, suppressClick, suppressMenu }
}
