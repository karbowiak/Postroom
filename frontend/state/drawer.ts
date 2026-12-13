// The navigation drawer's state below the desktop width: open or not, the finger's drag while it
// follows a swipe, and the responder handlers for the page's left edge and the open panel.
// shell/Drawer.tsx draws it; the folder rail opens it through DrawerContext.
import { cleanup, context, signal } from 'nsh'
import type { GestureResponderEvent, ResponderGestureState } from 'nsh/types'
import { isDesktop } from '../ui/theme'

/** A touch that starts this close to the left edge can pull the drawer open. */
const drawerEdge = 24
/** Horizontal travel before the drag claims the touch from scrolling. */
const claimDistance = 10
/** It settles open past this travel, or on a fling at least this fast (points per ms). */
const settleDistance = 96
const flingSpeed = 0.35
const settleMs = 220

export function createDrawer() {
  const open = signal(false)
  /** The drag's travel while a finger moves the drawer; null otherwise. */
  const drag = signal<{ dx: number; opening: boolean } | null>(null)
  /** It stays on screen while it slides out. */
  const shown = signal(false)
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => clearTimeout(hideTimer))
  function set(next: boolean) {
    clearTimeout(hideTimer)
    open.set(next)
    if (next) shown.set(true)
    else hideTimer = setTimeout(() => shown.set(false), settleMs)
  }
  const claims = (g: ResponderGestureState, opening: boolean) => {
    const toward = opening ? g.dx : -g.dx
    return toward > claimDistance && Math.abs(g.dx) > Math.abs(g.dy) * 1.5
  }
  // The responder's move and release carry the event alone: follow the finger's travel and speed here.
  let track = { x: 0, lastX: 0, lastT: 0, vx: 0 }
  const follow = (opening: boolean) => ({
    onResponderGrant: (e: GestureResponderEvent) => {
      track = { x: e.pageX, lastX: e.pageX, lastT: e.timestamp, vx: 0 }
      shown.set(true)
      drag.set({ dx: 0, opening })
    },
    onResponderMove: (e: GestureResponderEvent) => {
      const elapsed = e.timestamp - track.lastT
      if (elapsed > 0) track.vx = (e.pageX - track.lastX) / elapsed
      track.lastX = e.pageX
      track.lastT = e.timestamp
      drag.set({ dx: e.pageX - track.x, opening })
    },
    onResponderRelease: (e: GestureResponderEvent) => {
      const dx = e.pageX - track.x
      drag.set(null)
      set(Math.abs(track.vx) >= flingSpeed ? track.vx > 0 : opening ? dx >= settleDistance : dx > -settleDistance)
    },
    onResponderTerminate: () => { drag.set(null); set(!opening) },
  })
  /** Handlers for the page under the drawer: below the desktop width an edge swipe opens it. */
  const edge = {
    onMoveShouldSetResponderCapture: (_: GestureResponderEvent, g: ResponderGestureState) => !isDesktop() && !open() && g.x0 <= drawerEdge && claims(g, true),
    ...follow(true),
  }
  /** Handlers for the open drawer: a swipe to the left closes it. */
  const panel = {
    onMoveShouldSetResponderCapture: (_: GestureResponderEvent, g: ResponderGestureState) => open() && claims(g, false),
    ...follow(false),
  }
  return { open, shown, drag, set, edge, panel }
}
export type DrawerState = ReturnType<typeof createDrawer>
/** The drawer, for what opens it outside the top bar (the folder rail's "Show all folders"). */
export const DrawerContext = context<DrawerState | null>(null)
