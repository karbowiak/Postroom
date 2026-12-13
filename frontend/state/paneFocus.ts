// Per-workspace focus landmarks for Mail panes (F6 / Shift+F6 navigation).
import { cleanup, signal } from 'nsh'
import type { ViewRef } from 'nsh/types'

export type MailPane = 'sidebar' | 'list' | 'reader'
const order: MailPane[] = ['sidebar', 'list', 'reader']

type Stop = { ref: () => ViewRef | undefined; preferred: () => boolean }

export function createPaneFocus() {
  const stops = new Map<MailPane, Set<Stop>>()
  /** The pane the keyboard focus is in, as far as F6 knows. */
  const focusedPane = signal<MailPane | null>(null)

  /** Registers a view of `pane` that F6 may focus, while the calling component is mounted. */
  function paneStop(pane: MailPane, ref: () => ViewRef | undefined, preferred: () => boolean = () => false) {
    const stop: Stop = { ref, preferred }
    if (!stops.has(pane)) stops.set(pane, new Set())
    stops.get(pane)!.add(stop)
    cleanup(() => stops.get(pane)?.delete(stop))
  }

  /** The view F6 focuses in `pane`: its preferred stop, else its first one; none when the pane is not shown. */
  function target(pane: MailPane) {
    const all = [...(stops.get(pane) ?? [])].filter(stop => stop.ref())
    return (all.find(stop => stop.preferred()) ?? all[0])?.ref()
  }

  /** Moves the focus to the next pane that shows (`direction` 1) or the previous one (-1); returns where it went. */
  function cyclePane(direction: 1 | -1) {
    const current = focusedPane()
    const start = current ? order.indexOf(current) : direction === 1 ? -1 : 0
    for (let step = 1; step <= order.length; step++) {
      const pane = order[(start + direction * step + order.length * 2) % order.length]!
      const ref = target(pane)
      if (!ref) continue
      ref.focus()
      focusedPane.set(pane)
      return pane
    }
    return null
  }

  return { focusedPane, paneStop, cyclePane }
}

export type PaneFocusState = ReturnType<typeof createPaneFocus>
