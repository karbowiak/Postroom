// Tracks modal count and the control that triggered the most recent dialog/menu for focus restoration.
import { signal } from 'nsh'
import type { ViewRef } from 'nsh/types'

/** How many modals are open: shortcuts that act on the page beneath (Escape) wait while any is. */
export const openModals = signal(0)

/** The control the user pressed last, so a dialog it opened can give the keyboard focus back to it. */
let lastTrigger: { ref: ViewRef; at: number } | undefined

/** Notes `ref` as what opened the dialog or menu about to show (Button and Menu do this themselves). */
export function noteTrigger(ref: ViewRef | undefined) {
  if (ref) lastTrigger = { ref, at: Date.now() }
}

/** The trigger pressed just now, if any: a dialog that opens a moment after a press belongs to it. */
export function recentTrigger() {
  return lastTrigger && Date.now() - lastTrigger.at < 1500 ? lastTrigger.ref : undefined
}

/** Gives the keyboard focus back to `ref` once the closing dialog or sheet is gone. */
export function restoreFocus(ref: ViewRef | undefined) {
  if (ref) setTimeout(() => { try { ref.focus() } catch { /* the trigger went away with the dialog */ } }, 0)
}
