import { shallowRef } from 'vue'
import { useNative } from './useNative'
import { drawerEdge } from './useEdgeDrawer'

export type SwipeMailAction = 'archive' | 'trash' | 'read' | 'junk'
const swipeActions = {
  archive: { label: 'Archive', icon: 'i-lucide-archive' },
  trash: { label: 'Trash', icon: 'i-lucide-trash-2' },
  read: { label: 'Mark as read', icon: 'i-lucide-mail-open' },
  junk: { label: 'Junk', icon: 'i-lucide-shield-alert' },
} satisfies Record<SwipeMailAction, { label: string; icon: string }>

export function mailSwipeAction(offset: number): SwipeMailAction {
  if (offset < 0) return offset <= -152 ? 'trash' : 'archive'
  return offset >= 152 ? 'junk' : 'read'
}

/** `leftOnly` keeps one gesture: a left swipe to `archive`, however far, and no right swipe. */
export function useNativeMailSwipe(
  act: (action: SwipeMailAction, id: number) => void,
  options: { leftOnly?: boolean } = {},
) {
  const native = useNative()
  let start: { x: number; y: number; pointer: number; id: number } | undefined
  let suppressedClick: number | undefined
  const hint = shallowRef<{ id: number; action: SwipeMailAction; armed: boolean; right: boolean }>()
  function begin(event: PointerEvent, id: number) {
    suppressedClick = undefined
    if (!native.touchMailSwipe || event.pointerType !== 'touch' || !event.isPrimary) return
    // The left edge belongs to the navigation drawer.
    if (event.clientX <= drawerEdge) return
    start = { x: event.clientX, y: event.clientY, pointer: event.pointerId, id }
  }
  function cancel() {
    start = undefined
    hint.value = undefined
  }
  function move(event: PointerEvent) {
    if (!start || start.pointer !== event.pointerId) return
    const offset = options.leftOnly ? Math.min(0, event.clientX - start.x) : event.clientX - start.x
    const distance = Math.abs(offset)
    if (!hint.value && Math.abs(event.clientY - start.y) > Math.max(12, distance)) {
      cancel()
      return
    }
    const action = options.leftOnly ? 'archive' : mailSwipeAction(offset)
    const armed = distance >= 72
    if (armed && (!hint.value?.armed || hint.value.action !== action)) native.lightImpact()
    hint.value = distance > 16 ? { id: start.id, action, armed, right: offset > 0 } : undefined
  }
  function finish(event: PointerEvent) {
    if (!start || start.pointer !== event.pointerId) return
    move(event)
    const target = hint.value
    cancel()
    if (!target) return
    suppressedClick = target.id
    if (!target.armed) return
    native.lightImpact()
    act(target.action, target.id)
  }
  function suppressClick(event: MouseEvent, id: number) {
    if (event.detail === 0 || suppressedClick !== id) return false
    suppressedClick = undefined
    event.preventDefault()
    return true
  }
  return { supported: native.touchMailSwipe, hint, swipeActions, begin, move, finish, cancel, suppressClick }
}
