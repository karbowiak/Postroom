import { onBeforeUnmount, shallowRef, watch, type Ref } from 'vue'
import { useNative } from './useNative'

/** Pull distance that triggers a refresh, and the most the list follows the finger. */
export const pullThreshold = 72
const pullLimit = 120

/**
 * Pull to refresh on a touch screen: dragging down while the list in `root` is at its top pulls the
 * list down with resistance; letting go past the threshold runs `refresh`. `pull` drives the list
 * offset and the indicator; `refreshing` holds while `refresh` runs.
 */
export function usePullToRefresh(root: Ref<HTMLElement | undefined>, refresh: () => Promise<unknown>) {
  const native = useNative()
  const pull = shallowRef(0)
  const refreshing = shallowRef(false)
  let start: { x: number; y: number } | undefined
  let pulling = false
  let armed = false

  const scroller = () => root.value?.querySelector<HTMLElement>('.pane-scroll')
  function begin(event: TouchEvent) {
    start = undefined
    pulling = false
    if (refreshing.value || event.touches.length !== 1) return
    const list = scroller()
    if (!list || list.scrollTop > 0) return
    const touch = event.touches[0]!
    start = { x: touch.clientX, y: touch.clientY }
  }
  function move(event: TouchEvent) {
    if (!start) return
    const touch = event.touches[0]!
    const dy = touch.clientY - start.y
    const dx = touch.clientX - start.x
    if (!pulling) {
      if (dy < 8 || Math.abs(dx) > dy) {
        if (dy < -4 || Math.abs(dx) > 12) start = undefined
        return
      }
      pulling = true
    }
    if (event.cancelable) event.preventDefault()
    // Resistance: the list follows less the further it goes.
    pull.value = Math.min(pullLimit, dy * 0.5)
    const nowArmed = pull.value >= pullThreshold
    if (nowArmed !== armed) native.lightImpact()
    armed = nowArmed
  }
  async function end() {
    if (!start) return
    start = undefined
    if (!pulling) return
    pulling = false
    if (!armed) {
      pull.value = 0
      return
    }
    armed = false
    refreshing.value = true
    pull.value = pullThreshold * 0.8
    try {
      await Promise.all([refresh(), new Promise(resolve => setTimeout(resolve, 600))])
    } finally {
      refreshing.value = false
      pull.value = 0
    }
  }
  function attach(element: HTMLElement | undefined, previous?: HTMLElement) {
    previous?.removeEventListener('touchstart', begin)
    previous?.removeEventListener('touchmove', move)
    previous?.removeEventListener('touchend', end)
    previous?.removeEventListener('touchcancel', end)
    element?.addEventListener('touchstart', begin, { passive: true })
    element?.addEventListener('touchmove', move, { passive: false })
    element?.addEventListener('touchend', end)
    element?.addEventListener('touchcancel', end)
  }
  // The list pane mounts and unmounts with the Mail view, so follow the element.
  watch(root, (element, previous) => attach(element, previous), { flush: 'post' })
  onBeforeUnmount(() => attach(undefined, root.value))
  // The whole workspace follows the pull, so the offset lives on the root element.
  watch([pull, refreshing], ([offset, busy]) => {
    const root = document.documentElement
    root.style.setProperty('--pull', `${offset}px`)
    root.classList.toggle('is-pulling', offset > 0 && !busy && pulling)
    root.classList.toggle('is-pull-active', offset > 0 || busy)
  })
  return { pull, refreshing }
}
