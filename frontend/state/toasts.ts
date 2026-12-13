// Notifications, the reference's toasts: at most three, newest last, each gone after a few seconds
// (five, three on a phone, where they cover the bottom edge; app.vue). A toast with an action (Undo)
// stays eight seconds, so there is time to reach it. The timers stop while the pointer is over the
// stack or the keyboard focus is in it, and start again with the time they had left. The shell
// renders them (shell/Toasts.tsx) and binds ⌘Z / Ctrl+Z to the newest toast's Undo. `copyText` is
// every copy action: it writes to the clipboard and says how that went.
import { cleanup, Clipboard, signal } from 'nsh'
import type { Tone } from '../ui/controls'
import { isPhone } from '../ui/theme'

export interface Toast {
  id: number
  title: string
  description?: string
  tone?: Tone
  action?: { label: string; run: () => void }
}

/** A toast to show: a title alone (success or error by context), or a whole toast with an optional duration. */
export type ToastNote = string | (Omit<Toast, 'id'> & { duration?: number })

/** How long a toast stays: plain, on a phone, and with an action to take. */
export const toastDurations = { plain: 5000, phone: 3000, action: 8000 } as const

export function createToasts() {
  const items = signal<Toast[]>([])
  let next = 1
  /** Each toast's time left, and its running timer while not held. */
  const timers = new Map<number, { left: number; since: number; handle?: ReturnType<typeof setTimeout> }>()
  cleanup(() => {
    for (const timer of timers.values()) if (timer.handle !== undefined) clearTimeout(timer.handle)
    timers.clear()
  })
  /** What holds the timers (the pointer, the keyboard focus): they run while nothing does. */
  const holders = new Set<string>()

  function start(id: number) {
    const timer = timers.get(id)
    if (!timer || timer.handle !== undefined) return
    timer.since = Date.now()
    timer.handle = setTimeout(() => dismiss(id), timer.left)
  }
  function stop(id: number) {
    const timer = timers.get(id)
    if (!timer || timer.handle === undefined) return
    clearTimeout(timer.handle)
    timer.handle = undefined
    timer.left = Math.max(0, timer.left - (Date.now() - timer.since))
  }
  function dismiss(id: number) {
    const timer = timers.get(id)
    if (timer?.handle !== undefined) clearTimeout(timer.handle)
    timers.delete(id)
    items.set(items().filter(toast => toast.id !== id))
  }
  /** Shows `toast` for `duration` ms (0: until dismissed); by default 5 s, 3 s on a phone, 8 s with an action. */
  function notify(toast: Omit<Toast, 'id'>, duration: number = toast.action ? toastDurations.action : isPhone() ? toastDurations.phone : toastDurations.plain) {
    const id = next++
    const shown = [...items(), { ...toast, id }]
    for (const dropped of shown.slice(0, -3)) dismiss(dropped.id)
    items.set(shown.slice(-3))
    if (duration > 0) {
      timers.set(id, { left: duration, since: Date.now() })
      if (!holders.size) start(id)
    }
    return id
  }
  /** Stops every toast's timer while `holder` (`'pointer'`, `'focus'`) is on the stack. */
  function hold(holder: string) {
    holders.add(holder)
    for (const id of timers.keys()) stop(id)
  }
  /** `holder` left: the timers go on once nothing holds them. */
  function release(holder: string) {
    holders.delete(holder)
    if (!holders.size) for (const id of timers.keys()) start(id)
  }
  /** The newest toast with an action: what ⌘Z undoes. */
  const latestAction = () => [...items()].reverse().find(toast => toast.action)
  /** Runs the newest toast's action (its Undo) and dismisses it; false when none has one. */
  function runLatestAction() {
    const toast = latestAction()
    if (!toast) return false
    dismiss(toast.id)
    toast.action!.run()
    return true
  }
  function show(note: ToastNote, tone: Tone) {
    const { duration, ...toast } = typeof note === 'string' ? { title: note, tone, duration: undefined } : note
    notify(toast, ...(duration === undefined ? [] : [duration]))
  }
  /**
   * Copies `text` and shows `success`, or `failure` when the platform refused the write or threw.
   * Resolves whether the text was written or requested; a platform that cannot tell answers `requested`.
   */
  async function copyText(text: string, success: ToastNote, failure: ToastNote = 'Could not copy to the clipboard') {
    let result: string
    try { result = await Clipboard.writeText(text) } catch { result = 'failed' }
    const ok = result !== 'failed'
    show(ok ? success : failure, ok ? 'success' : 'error')
    return ok
  }
  return { items, notify, dismiss, hold, release, latestAction, runLatestAction, copyText }
}
