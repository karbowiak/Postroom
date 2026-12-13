// The phone's chrome (the top bar and the list's tool row) slides away while a list scrolls down
// and comes back as it scrolls up, as the reference's `chrome-hidden` does below 700pt.
import { signal } from 'nsh'
import type { ScrollEvent } from 'nsh/types'

/** Scrolling at least this far one way decides; less is a jitter. */
const threshold = 12
/** Near the top the chrome always shows. */
const topZone = 48

export function createChrome() {
  const hidden = signal(false)
  let last = 0
  return {
    hidden,
    /** A list's `onScroll`: hide on the way down, show on the way up or near the top. */
    follow(event: ScrollEvent) {
      const y = event.offset.y
      if (y < topZone) { hidden.set(false); last = y; return }
      if (y - last > threshold) { hidden.set(true); last = y }
      else if (last - y > threshold) { hidden.set(false); last = y }
    },
    show() { hidden.set(false) },
  }
}
