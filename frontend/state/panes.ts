// Resizable pane widths, the reference's usePaneWidths: limits and defaults per pane, kept on this
// device (the reference keeps them in a cookie, so they are per device there too).
import { cleanup, signal, Storage } from 'nsh'

/** The panes a person can resize on a wide layout, with their limits and defaults in points. */
export const paneLimits = {
  sidebar: { min: 180, max: 400, fallback: 236 },
  list: { min: 300, max: 680, fallback: 380 },
} as const
export type ResizablePane = keyof typeof paneLimits

const storageKey = 'postroom.panes'
const clamp = (pane: ResizablePane, width: number) => Math.round(Math.min(paneLimits[pane].max, Math.max(paneLimits[pane].min, width)))

export function createPaneWidths() {
  const widths = {
    sidebar: signal<number>(paneLimits.sidebar.fallback),
    list: signal<number>(paneLimits.list.fallback),
  }
  // The folder sidebar folded to the mailbox rail (desktop widths).
  const collapsed = signal(false)
  let touched = false
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => clearTimeout(saveTimer))
  const save = () => {
    clearTimeout(saveTimer)
    // A drag sets many widths; store the last one.
    saveTimer = setTimeout(() => {
      void Storage.setItem(storageKey, JSON.stringify({ sidebar: widths.sidebar(), list: widths.list(), collapsed: collapsed() })).catch(() => {})
    }, 250)
  }
  void Storage.getItem(storageKey).then(saved => {
    if (!saved || touched) return
    const parsed = JSON.parse(saved) as Partial<Record<ResizablePane, number>> & { collapsed?: boolean }
    for (const pane of ['sidebar', 'list'] as const) {
      if (typeof parsed[pane] === 'number' && Number.isFinite(parsed[pane])) widths[pane].set(clamp(pane, parsed[pane]!))
    }
    if (typeof parsed.collapsed === 'boolean') collapsed.set(parsed.collapsed)
  }).catch(() => {})
  return {
    sidebar: () => widths.sidebar(),
    list: () => widths.list(),
    collapsed: () => collapsed(),
    collapse(value: boolean) {
      touched = true
      collapsed.set(value)
      save()
    },
    set(pane: ResizablePane, width: number) {
      touched = true
      widths[pane].set(clamp(pane, width))
      save()
    },
    reset(pane: ResizablePane) {
      touched = true
      widths[pane].set(paneLimits[pane].fallback)
      save()
    },
  }
}

export type PaneWidths = ReturnType<typeof createPaneWidths>
