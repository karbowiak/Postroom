// What a mail action says when it finishes, ported from the reference (app/utils/mail-action-feedback.ts,
// app/utils/mail-reader.ts).
import type { Schemas } from '../api/client'
import type { MailActionKind } from '../api/types'

type Change = Schemas['MailActionChange']

const sameFlags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(flag => b.includes(flag))
const changed = (change: Change) =>
  change.before.folder !== change.after.folder || change.before.mailAccountId !== change.after.mailAccountId || !sameFlags(change.before.flags, change.after.flags)
const folderName = (path: string) => path.toUpperCase() === 'INBOX' ? 'Inbox' : path

export function mailActionFeedback(action: MailActionKind, result: Pick<Schemas['MailActionResult'], 'changes'>, subject?: string) {
  const changes = result.changes.filter(changed)
  const count = changes.length
  const destinations = [...new Set((count ? changes : result.changes).map(change => folderName(change.after.folder)))].join(', ')
  const labels: Record<MailActionKind, { single: string; plural: string; unchanged: string }> = {
    read: { single: 'Marked as read', plural: 'marked as read', unchanged: 'Already marked as read' },
    unread: { single: 'Marked as unread', plural: 'marked as unread', unchanged: 'Already marked as unread' },
    flag: { single: 'Message flagged', plural: 'flagged', unchanged: 'Already flagged' },
    unflag: { single: 'Flag removed', plural: 'unflagged', unchanged: 'Flag already removed' },
    archive: { single: 'Message archived', plural: 'archived', unchanged: 'Already in Archive' },
    trash: { single: 'Moved to Deleted', plural: 'moved to Deleted', unchanged: 'Already in Deleted' },
    junk: { single: 'Marked as junk', plural: 'marked as junk', unchanged: 'Already in Junk' },
    'not-junk': { single: 'Moved back to Inbox', plural: 'moved back to Inbox', unchanged: 'Already in Inbox' },
    move: { single: `Moved to ${destinations}`, plural: `moved to ${destinations}`, unchanged: `Already in ${destinations}` },
  }
  const label = labels[action]
  const locations = [...new Set(changes.filter(c => c.before.folder !== c.after.folder).map(c => `${folderName(c.before.folder)} → ${folderName(c.after.folder)}`))]
  const message = subject?.replace(/\s+/g, ' ').trim().slice(0, 160)
  const description = [message, ...locations].filter(Boolean).join(' · ')
  return {
    title: count === 0 ? label.unchanged : count === 1 ? label.single : `${count} messages ${label.plural}`,
    description: description || (count === 1 ? '1 message' : count > 1 ? `${count} messages` : undefined),
    canUndo: count > 0,
  }
}

/** Actions that take a message out of the current list. */
export const filingActions: readonly MailActionKind[] = ['archive', 'trash', 'junk', 'not-junk', 'move']

/** After filing the open message, the reader shows its newer neighbour, else the older one, as in the reference. */
export function nextMailAfterFiling<T extends { id: number; placementId?: number }>(rows: readonly T[], target: number): T | null {
  const index = rows.findIndex(row => (row.placementId ?? row.id) === target || row.id === target)
  if (index < 0) return null
  return rows[index - 1] ?? rows[index + 1] ?? null
}

/**
 * What a mail action's state means for the toast. The backend answers 202 with `running` after
 * 10 s, and `partial`, `failed` or `uncertain` with failures; only `done` offers Undo.
 */
export function mailActionProblem(result: Pick<Schemas['MailActionResult'], 'state' | 'failures' | 'error'>): { title: string; description?: string } | null {
  if (result.state === 'done' || result.state === 'running') return null
  const failed = result.failures.length
  const reasons = [...new Set([result.error, ...result.failures.map(failure => failure.error)].filter((text): text is string => Boolean(text?.trim())))]
  const description = reasons.join(' · ') || undefined
  if (result.state === 'partial') return { title: failed === 1 ? '1 message did not change' : `${failed} messages did not change`, description }
  if (result.state === 'uncertain') return { title: 'The server did not confirm the change', description: description ?? 'Check the folder before trying again.' }
  return { title: 'The action did not finish', description }
}

/** Reads an action until it leaves `running`, about once a second, for at most `timeout` ms; null if it is still running then. */
export async function waitForMailAction<T extends { state: string }>(
  read: () => Promise<T>, options: { interval?: number; timeout?: number; sleep?: (ms: number) => Promise<void>; aborted?: () => boolean } = {},
): Promise<T | null> {
  const interval = options.interval ?? 1000
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const deadline = Date.now() + (options.timeout ?? 120_000)
  for (let wait = interval; Date.now() < deadline; wait = Math.min(wait * 1.5, 5000)) {
    await sleep(wait)
    if (options.aborted?.()) return null
    const latest = await read()
    if (options.aborted?.()) return null
    if (latest.state !== 'running') return latest
  }
  return null
}
