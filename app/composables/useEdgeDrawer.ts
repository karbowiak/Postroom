import { nextTick, onBeforeUnmount, onMounted, shallowRef, watch, type Ref } from 'vue'

/** A touch that starts this close to the left edge can pull the navigation drawer open. */
export const drawerEdge = 24
/** Horizontal travel before the drag claims the touch from scrolling. */
const claimDistance = 10
/** The drawer settles open past this travel, or on a fling at least this fast (px per ms). */
const settleDistance = 96
const flingSpeed = 0.35
/** The scrim reaches full opacity at this travel. */
const scrimDistance = 280

/** Whether a released drag leaves the drawer open. */
export function settleOpen(offset: number, velocity: number, opening: boolean) {
  if (Math.abs(velocity) >= flingSpeed) return velocity > 0
  return opening ? offset >= settleDistance : offset > -settleDistance
}

/** The drawer transform and scrim opacity for a drag of `offset` px. */
export function dragFrame(offset: number, opening: boolean) {
  const travel = opening ? Math.max(0, offset) : Math.min(0, offset)
  const scrim = opening ? travel / scrimDistance : 1 + travel / scrimDistance
  return {
    x: opening ? `min(0px, calc(-100% + ${travel}px))` : `${travel}px`,
    scrim: Math.min(1, Math.max(0, scrim)).toFixed(3),
  }
}

/** A rightward swipe anywhere opens the drawer, except on controls that use horizontal touch themselves. */
const swipeExempt =
  'input, textarea, select, [contenteditable], [data-swipe-exempt], .search-scope, .tag-strip, .swipe-row-open'

type Track = { x: number; y: number; lastX: number; lastT: number; velocity: number; opening: boolean }

/**
 * Edge swipe for the navigation drawer: a drag from the left edge opens it and follows the finger,
 * a drag on the open drawer closes it. Mail-row swipes ignore touches in the edge zone, so the two
 * never share a touch. A touch that the system takes for its back gesture arrives as touchcancel.
 */
export function useEdgeDrawer(
  open: Ref<boolean>,
  enabled: () => boolean,
  /** Told whether an edge swipe can open the drawer now, so a native shell can reserve the edge. */
  available?: (canOpen: boolean) => void,
) {
  /** Set once a drag moved the drawer, so its entry animation does not replay. */
  const dragged = shallowRef(false)
  let track: Track | undefined
  let claimed = false
  let settling: ReturnType<typeof setTimeout> | undefined

  const root = () => document.documentElement
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  function paint(offset: number, opening: boolean) {
    const frame = dragFrame(offset, opening)
    root().style.setProperty('--drawer-x', frame.x)
    root().style.setProperty('--drawer-scrim', frame.scrim)
  }
  function clear() {
    root().classList.remove('drawer-dragging', 'drawer-settling')
    root().style.removeProperty('--drawer-x')
    root().style.removeProperty('--drawer-scrim')
  }

  function start(event: TouchEvent) {
    track = undefined
    claimed = false
    if (event.touches.length !== 1 || settling || !enabled()) return
    const touch = event.touches[0]!
    const target = event.target instanceof Element ? event.target : null
    if (open.value) {
      if (!target?.closest('.workspace-navigation-drawer')) return
    } else if (
      document.querySelector('[role="dialog"]') ||
      (touch.clientX > drawerEdge && target?.closest(swipeExempt))
    ) {
      return
    }
    const now = event.timeStamp
    track = {
      x: touch.clientX,
      y: touch.clientY,
      lastX: touch.clientX,
      lastT: now,
      velocity: 0,
      opening: !open.value,
    }
  }
  function claim(dx: number, dy: number) {
    if (Math.abs(dy) > claimDistance && Math.abs(dy) > Math.abs(dx)) {
      track = undefined
      return
    }
    const toward = track!.opening ? dx : -dx
    if (toward < claimDistance || Math.abs(dx) <= Math.abs(dy)) return
    claimed = true
    root().classList.add('drawer-dragging')
    dragged.value = true
    open.value = true
  }
  function move(event: TouchEvent) {
    if (!track) return
    const touch = event.touches[0]!
    const dx = touch.clientX - track.x
    const dy = touch.clientY - track.y
    // Keep a sideways touch in the drawer's direction from the browser before the drag claims it,
    // or it starts its own pan. A swipe the other way stays free for the mail rows.
    const toward = track.opening ? dx : -dx
    if (event.cancelable && Math.abs(dx) >= Math.abs(dy) && toward > 0) event.preventDefault()
    if (!claimed) claim(dx, dy)
    if (!claimed || !track) return
    const elapsed = event.timeStamp - track.lastT
    if (elapsed > 0) track.velocity = (touch.clientX - track.lastX) / elapsed
    track.lastX = touch.clientX
    track.lastT = event.timeStamp
    paint(dx, track.opening)
  }
  function settle(toOpen: boolean) {
    root().classList.add('drawer-settling')
    root().style.setProperty('--drawer-x', toOpen ? '0px' : '-100%')
    root().style.setProperty('--drawer-scrim', toOpen ? '1' : '0')
    const done = () => {
      settling = undefined
      if (toOpen) return clear()
      open.value = false
      // Unmount with the animation still off, then restore the classes.
      void nextTick(() =>
        setTimeout(() => {
          clear()
          dragged.value = false
        }, 0),
      )
    }
    if (reducedMotion()) done()
    else settling = setTimeout(done, 200)
  }
  function end(event: TouchEvent) {
    const current = track
    track = undefined
    if (!current || !claimed) return
    claimed = false
    const touch = event.changedTouches[0]
    const offset = touch ? touch.clientX - current.x : 0
    const stale = event.timeStamp - current.lastT > 80
    settle(
      event.type === 'touchcancel'
        ? !current.opening
        : settleOpen(offset, stale ? 0 : current.velocity, current.opening),
    )
  }

  let reported: boolean | undefined
  function report() {
    const canOpen = enabled() && !open.value
    if (canOpen === reported) return
    reported = canOpen
    available?.(canOpen)
  }
  watch(open, value => {
    if (!value && !root().classList.contains('drawer-dragging')) dragged.value = false
    report()
  })
  onMounted(() => {
    report()
    window.addEventListener('resize', report)
    window.addEventListener('touchstart', start, { passive: true })
    window.addEventListener('touchmove', move, { passive: false })
    window.addEventListener('touchend', end)
    window.addEventListener('touchcancel', end)
  })
  onBeforeUnmount(() => {
    if (reported) available?.(false)
    window.removeEventListener('resize', report)
    window.removeEventListener('touchstart', start)
    window.removeEventListener('touchmove', move)
    window.removeEventListener('touchend', end)
    window.removeEventListener('touchcancel', end)
    clearTimeout(settling)
    clear()
  })
  return { dragged }
}
