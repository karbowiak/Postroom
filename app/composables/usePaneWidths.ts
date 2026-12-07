import { computed } from 'vue'

/** The panes a person can resize on a desktop layout, with their limits and defaults in px. */
export const paneLimits = {
  sidebar: { min: 180, max: 400, fallback: 236 },
  list: { min: 300, max: 680, fallback: 380 },
} as const
export type ResizablePane = keyof typeof paneLimits
type PaneWidths = Partial<Record<ResizablePane, number>>

/** Keeps a width inside its pane's limits, rounded to whole pixels. */
export function clampPaneWidth(pane: ResizablePane, width: number) {
  const { min, max } = paneLimits[pane]
  return Math.round(Math.min(max, Math.max(min, width)))
}

/**
 * The sidebar and mail list widths a person chose by dragging. They live in a cookie, not in
 * browser storage, so the server renders the page at those widths and nothing jumps on load.
 * A pane without a saved width keeps the stylesheet's default.
 */
export function usePaneWidths() {
  const saved = useCookie<PaneWidths>('postroom-panes', {
    default: () => ({}),
    maxAge: 60 * 60 * 24 * 365,
    sameSite: 'lax',
  })
  const style = computed(() => ({
    ...(saved.value.sidebar ? { '--sidebar-width': `${saved.value.sidebar}px` } : {}),
    ...(saved.value.list ? { '--mail-list-width': `${saved.value.list}px` } : {}),
  }))
  function set(pane: ResizablePane, width: number) {
    saved.value = { ...saved.value, [pane]: clampPaneWidth(pane, width) }
  }
  function reset(pane: ResizablePane) {
    const { [pane]: _removed, ...rest } = saved.value
    saved.value = rest
  }
  return { saved, style, set, reset }
}
