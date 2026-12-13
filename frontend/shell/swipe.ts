// Back and Forward by a two-finger swipe on a touchpad, as Safari's: the shell listens around the
// whole window, and a message's web view reports its own (mail_render/bridge.js, the same rule).
// The system's own page swipe (three fingers on macOS) comes through postroom-native's HistorySwipes.
import { signal } from 'nsh'
import type { WheelEvent } from 'nsh/types'

/**
 * Whether a two-finger sideways scroll swipes between pages here: the system's setting ("Swipe
 * between pages" with two fingers, or two and three), which the shell reads at start. Off, such a
 * scroll only scrolls, as in the system's other apps.
 */
export const scrollSwipes = signal(false)

/** How far a swipe travels sideways before it counts, and the pause that ends one, in points and ms. */
export const SWIPE_DISTANCE = 120
export const SWIPE_PAUSE = 250

/**
 * A swipe goes back or forward once its sideways travel passes SWIPE_DISTANCE and is three times its
 * vertical. Wheel events come without phases, so a pause ends a swipe, and its momentum after the
 * fingers lift does not count twice. With natural scrolling a swipe to the right scrolls left
 * (negative x), and goes back. A mouse wheel's notches (`lines`) never count.
 */
export function swipeHistory(back: () => void, forward: () => void, now: () => number = Date.now) {
  let x = 0
  let y = 0
  let last = 0
  let done = false
  return (e: Pick<WheelEvent, 'delta' | 'deltaMode'>) => {
    if (e.deltaMode !== 'points') return
    const at = now()
    if (at - last > SWIPE_PAUSE) { x = 0; y = 0; done = false }
    last = at
    if (done) return
    x += e.delta.x
    y += e.delta.y
    if (Math.abs(x) < SWIPE_DISTANCE || Math.abs(x) < 3 * Math.abs(y)) return
    done = true
    if (x < 0) back()
    else forward()
  }
}
