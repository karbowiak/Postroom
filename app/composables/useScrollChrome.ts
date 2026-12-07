import { onBeforeUnmount, onMounted, shallowRef, type Ref } from 'vue'

/** Scroll this far in one direction before the bars move, so a small wobble does not flicker them. */
const travelDistance = 24
/** Near the top of a view the bars always show. */
const topZone = 48

type ScrollPosition = { top: number; max: number }

/**
 * The next hidden state after a scroll from `previous` to `next`. `travel` is the distance scrolled
 * in the current direction; it resets when the direction changes. A view at its end can shrink its
 * scroll range when the bars hide, which moves it back up without a finger: that keeps the state.
 */
export function scrollChromeStep(hidden: boolean, travel: number, previous: number, next: ScrollPosition) {
  if (next.top <= topZone) return { hidden: false, travel: 0 }
  const delta = next.top - previous
  if (!delta) return { hidden, travel }
  if (delta < 0 && next.top >= next.max - 1) return { hidden, travel: 0 }
  const moved = Math.sign(delta) === Math.sign(travel) ? travel + delta : delta
  return { hidden: Math.abs(moved) >= travelDistance ? moved > 0 : hidden, travel: moved }
}

/**
 * Phone bars that slide away while a view scrolls down and return when it scrolls up. It listens for
 * scrolls anywhere under `root`; CSS does the hiding, so nothing here measures the layout.
 */
export function useScrollChrome(root: Ref<HTMLElement | null>, enabled: () => boolean) {
  const hidden = shallowRef(false)
  const positions = new WeakMap<EventTarget, number>()
  let travel = 0
  let phone: MediaQueryList | undefined
  function onScroll(event: Event) {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const top = target.scrollTop
    const previous = positions.get(target) ?? 0
    positions.set(target, top)
    if (!phone?.matches || !enabled()) {
      hidden.value = false
      travel = 0
      return
    }
    const step = scrollChromeStep(hidden.value, travel, previous, {
      top,
      max: target.scrollHeight - target.clientHeight,
    })
    travel = step.travel
    hidden.value = step.hidden
  }
  function reset() {
    hidden.value = false
    travel = 0
  }
  onMounted(() => {
    phone = window.matchMedia('(width < 700px)')
    phone.addEventListener('change', reset)
    root.value?.addEventListener('scroll', onScroll, { capture: true, passive: true })
  })
  onBeforeUnmount(() => {
    phone?.removeEventListener('change', reset)
    root.value?.removeEventListener('scroll', onScroll, { capture: true })
  })
  return { hidden, reset }
}
