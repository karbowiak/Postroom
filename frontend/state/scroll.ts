// Remembered scroll positions, so coming back to a list or a page (Back, the phone's back arrow,
// another page and back) puts it where it was. Kept on the workspace, which outlives the views.
import { cleanup, effect, untracked } from 'nsh'
import type { Accessor } from 'nsh'
import type { ListRef, ScrollEvent, ScrollRef } from 'nsh/types'

/** Where a virtualized list's viewport starts: its first row and how far into it. */
type ListPosition = { index: number; offset: number }

export function createScrollMemory() {
  const lists = new Map<string, ListPosition>()
  const offsets = new Map<string, number>()
  return { lists, offsets }
}
export type ScrollMemory = ReturnType<typeof createScrollMemory>

/** How long a scroll rests before its position is saved. */
const settleMs = 150

/**
 * For a `List`: give it `ref` and `onScroll`. While `key()` names a context (a mailbox and tab, an
 * address book) the list saves where its viewport starts; once `ready()` (its rows have loaded) it
 * returns there, by row, so recycled and re-measured rows do not throw it off.
 */
export function useListMemory(memory: ScrollMemory, key: Accessor<string>, ready: Accessor<boolean>) {
  let list: ListRef | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let restoreTimer: ReturnType<typeof setTimeout> | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let restoreGen = 0
  let restoring = false
  cleanup(() => { clearTimeout(timer); clearTimeout(restoreTimer); clearTimeout(settleTimer) })
  const save = () => {
    const at = untracked(key)
    void list?.measureScrollPosition().then(position => {
      if (position && !restoring) memory.lists.set(at, position)
    }).catch(() => {})
  }
  /** The context the list last returned to: each context is restored once, when its rows arrive. */
  let restoredFor: string | null = null
  effect(() => {
    const at = key()
    if (!ready()) return
    untracked(() => {
      if (!list || restoredFor === at) return
      const saved = memory.lists.get(at)
      // A first showing without a saved place keeps whatever the list does itself (a deep-linked
      // message scrolled into view); a switch to another context without one starts at the top.
      const switched = restoredFor !== null
      restoredFor = at
      if (!saved && !switched) return
      const gen = ++restoreGen
      clearTimeout(restoreTimer)
      clearTimeout(settleTimer)
      restoring = true
      // After this turn's rows are laid out.
      restoreTimer = setTimeout(() => {
        if (gen !== restoreGen) return
        if (saved) list?.scrollToIndex({ index: saved.index, viewOffset: -saved.offset, animated: false })
        else list?.scrollToOffset({ offset: 0, animated: false })
        settleTimer = setTimeout(() => { if (gen === restoreGen) restoring = false }, settleMs)
      }, 0)
    })
  })
  return {
    ref: (node: ListRef) => { list = node },
    onScroll: () => {
      if (restoring) return
      clearTimeout(timer)
      timer = setTimeout(save, settleMs)
    },
  }
}

/**
 * For a `Scroll`: the same by offset, restored when it mounts and when `key()` changes. Content that
 * loads after the view appears (a settings section's data) can leave it too short at first, so the
 * restore tries again a few times while the page grows.
 */
export function useScrollMemory(memory: ScrollMemory, key: Accessor<string>) {
  let scroll: ScrollRef | undefined
  let restoring = false
  let timers: ReturnType<typeof setTimeout>[] = []
  cleanup(() => { timers.forEach(clearTimeout); timers = [] })
  const restore = (y: number) => {
    timers.forEach(clearTimeout)
    restoring = true
    timers = [0, 120, 350, 700].map(delay => setTimeout(() => scroll?.scrollTo({ y, animated: false }), delay))
    timers.push(setTimeout(() => { restoring = false }, 700 + settleMs))
  }
  /** The context last shown: a saved place comes back; a switch to an unsaved one starts at the top. */
  let shownFor: string | null = null
  effect(() => {
    const at = key()
    untracked(() => {
      if (!scroll || shownFor === at) return
      const switched = shownFor !== null
      shownFor = at
      const y = memory.offsets.get(at)
      if (y) restore(y)
      // A new context starts at the top once; no retries, so they cannot fight the user's own scroll.
      else if (switched) scroll.scrollTo({ y: 0, animated: false })
    })
  })
  return {
    ref: (node: ScrollRef) => {
      scroll = node
      shownFor = untracked(key)
      const y = memory.offsets.get(shownFor)
      // Only a saved place is restored; a fresh page is left alone (a press may be scrolling it).
      if (y) restore(y)
    },
    onScroll: (event: ScrollEvent) => { if (!restoring) memory.offsets.set(untracked(key), event.offset.y) },
  }
}
