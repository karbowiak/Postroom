/** Keep one tab in the focus order and activate tabs as keyboard focus moves. */
export function tablistKeys(event: KeyboardEvent) {
  const tabs = Array.from(
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  )
  const from = tabs.indexOf(event.target as HTMLButtonElement)
  if (from < 0) return
  const indices: Record<string, number> = {
    ArrowLeft: (from - 1 + tabs.length) % tabs.length,
    ArrowRight: (from + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }
  const next = tabs[indices[event.key] ?? -1]
  if (!next) return
  event.preventDefault()
  next.focus()
  next.click()
}
