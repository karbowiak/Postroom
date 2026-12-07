import { onScopeDispose } from 'vue'
import { useNative } from './useNative'

/** How long a finger rests before the press counts, and how far it may drift meanwhile. */
const pressDelay = 450
const slop = 10

/**
 * A long press with a finger, for actions that a double-click starts with a mouse (such as
 * creating an event on a calendar day). Moving the finger, as in a scroll, cancels it. Bind
 * `start` to pointerdown and `move`/`cancel` to pointermove, pointerup and pointercancel.
 */
export function useLongPress() {
  const native = useNative()
  let timer: ReturnType<typeof setTimeout> | undefined
  let origin: { x: number; y: number; pointer: number } | undefined

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    origin = undefined
  }
  function start(event: PointerEvent, action: () => void) {
    cancel()
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    origin = { x: event.clientX, y: event.clientY, pointer: event.pointerId }
    timer = setTimeout(() => {
      cancel()
      native.lightImpact()
      action()
    }, pressDelay)
  }
  function move(event: PointerEvent) {
    if (origin?.pointer !== event.pointerId) return
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > slop) cancel()
  }
  onScopeDispose(cancel)
  return { start, move, cancel }
}
