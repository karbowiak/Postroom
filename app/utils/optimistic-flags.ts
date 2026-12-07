import type { MailActionKind } from '../../shared/mail'

/** The card field and IMAP flag that a read or star action changes, and the value it sets. */
export type FlagChange = { field: 'unread' | 'starred'; flag: '\\Seen' | '\\Flagged'; on: boolean }

const changes: Partial<Record<MailActionKind, FlagChange>> = {
  read: { field: 'unread', flag: '\\Seen', on: true },
  unread: { field: 'unread', flag: '\\Seen', on: false },
  flag: { field: 'starred', flag: '\\Flagged', on: true },
  unflag: { field: 'starred', flag: '\\Flagged', on: false },
}

/** The flag change of an action that only marks mail; moves and deletes return nothing. */
export function flagChange(action: MailActionKind) {
  return changes[action]
}

type FlagRow = { id: number | string; flags: string[] }
type CardRow = { id: number; unread: boolean; starred: boolean }

/**
 * Applies the change at once to every copy of the messages on screen, list rows with IMAP flags
 * and card rows with booleans, so the interface does not wait for the server. Returns a function
 * that restores what was there, for when the server refuses the change.
 */
export function applyFlagChange(
  change: FlagChange,
  ids: readonly number[],
  flagRows: Iterable<FlagRow>,
  cardRows: Iterable<CardRow>,
) {
  const targets = new Set(ids)
  const restore: (() => void)[] = []
  for (const row of flagRows) {
    if (!targets.has(Number(row.id)) || row.flags.includes(change.flag) === change.on) continue
    const before = row.flags
    row.flags = change.on ? [...before, change.flag] : before.filter(flag => flag !== change.flag)
    restore.push(() => (row.flags = before))
  }
  // A card's `unread` is the opposite of the \Seen flag; `starred` matches \Flagged.
  const value = change.field === 'unread' ? !change.on : change.on
  for (const row of cardRows) {
    if (!targets.has(row.id) || row[change.field] === value) continue
    row[change.field] = value
    restore.push(() => (row[change.field] = !value))
  }
  return () => restore.forEach(undo => undo())
}
