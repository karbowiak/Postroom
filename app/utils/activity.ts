/** How many entries an activity list shows before it offers to expand. */
export const ACTIVITY_PREVIEW = 5

/**
 * Folds runs of consecutive items that share a key into one entry, so a dozen identical
 * "Mail · success" syncs read as one line with a count. Order is kept (newest first).
 */
export function collapse<T>(items: T[], key: (item: T) => string) {
  const groups: { key: string; item: T; items: T[] }[] = []
  for (const item of items) {
    const name = key(item)
    const last = groups.at(-1)
    if (last && last.key === name) last.items.push(item)
    else groups.push({ key: name, item, items: [item] })
  }
  return groups
}

const actionNames: Record<string, string> = {
  read: 'Marked read',
  unread: 'Marked unread',
  flag: 'Flagged',
  unflag: 'Unflagged',
  archive: 'Archived',
  trash: 'Moved to Trash',
  junk: 'Marked as junk',
  'not-junk': 'Marked not junk',
  move: 'Moved',
}
export function actionLabel(kind: string, folder?: string | null) {
  if (kind === 'move' && folder) return `Moved to ${folder}`
  return actionNames[kind] || kind
}

/** "14:19" for today, "31 Oct 14:19" otherwise. */
export function shortTime(value: string | number, now = new Date()) {
  const date = new Date(value)
  if (Number.isNaN(+date)) return ''
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === now.toDateString()) return time
  return `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`
}

export function money(value: number) {
  if (value === 0) return '$0'
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(value < 10 ? 2 : 0)}`
}
