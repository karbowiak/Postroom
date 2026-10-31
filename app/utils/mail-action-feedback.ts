import type { MailActionChange, MailActionKind, MailActionResult } from '../../shared/mail'

export function mailActionChanged(change: MailActionChange) {
  return (
    change.before.folder !== change.after.folder ||
    JSON.stringify([...change.before.flags].sort()) !== JSON.stringify([...change.after.flags].sort())
  )
}

function folderName(path: string) {
  return path.toUpperCase() === 'INBOX' ? 'Inbox' : path
}

export function mailActionFeedback(
  action: MailActionKind,
  result: Pick<MailActionResult, 'changes'>,
  subject?: string,
) {
  const changes = result.changes.filter(mailActionChanged)
  const count = changes.length
  const destinations = [
    ...new Set((count ? changes : result.changes).map(change => folderName(change.after.folder))),
  ].join(', ')
  const labels: Record<MailActionKind, { single: string; plural: string; unchanged: string; icon: string }> =
    {
      read: {
        single: 'Marked as read',
        plural: 'marked as read',
        unchanged: 'Already marked as read',
        icon: 'i-lucide-mail-open',
      },
      unread: {
        single: 'Marked as unread',
        plural: 'marked as unread',
        unchanged: 'Already marked as unread',
        icon: 'i-lucide-mail',
      },
      flag: {
        single: 'Message flagged',
        plural: 'flagged',
        unchanged: 'Already flagged',
        icon: 'i-lucide-flag',
      },
      unflag: {
        single: 'Flag removed',
        plural: 'unflagged',
        unchanged: 'Flag already removed',
        icon: 'i-lucide-flag-off',
      },
      archive: {
        single: 'Message archived',
        plural: 'archived',
        unchanged: 'Already in Archive',
        icon: 'i-lucide-archive',
      },
      trash: {
        single: 'Moved to Deleted',
        plural: 'moved to Deleted',
        unchanged: 'Already in Deleted',
        icon: 'i-lucide-trash-2',
      },
      junk: {
        single: 'Marked as junk',
        plural: 'marked as junk',
        unchanged: 'Already in Junk',
        icon: 'i-lucide-shield-alert',
      },
      'not-junk': {
        single: 'Moved back to Inbox',
        plural: 'moved back to Inbox',
        unchanged: 'Already in Inbox',
        icon: 'i-lucide-shield-check',
      },
      move: {
        single: `Moved to ${destinations}`,
        plural: `moved to ${destinations}`,
        unchanged: `Already in ${destinations}`,
        icon: 'i-lucide-folder-input',
      },
    }
  const label = labels[action]
  const locations = [
    ...new Set(
      changes
        .filter(change => change.before.folder !== change.after.folder)
        .map(change => `${folderName(change.before.folder)} → ${folderName(change.after.folder)}`),
    ),
  ]
  const message = subject?.replace(/\s+/g, ' ').trim().slice(0, 160)
  const description = [message, ...locations].filter(Boolean).join(' · ')
  const restoredLocations = [
    ...new Set(
      changes
        .filter(change => change.before.folder !== change.after.folder)
        .map(change => `${folderName(change.after.folder)} → ${folderName(change.before.folder)}`),
    ),
  ]
  return {
    title: count === 0 ? label.unchanged : count === 1 ? label.single : `${count} messages ${label.plural}`,
    description: description || (count === 1 ? '1 message' : count > 1 ? `${count} messages` : undefined),
    icon: label.icon,
    canUndo: count > 0,
    undoDescription: [message, ...restoredLocations].filter(Boolean).join(' · ') || undefined,
  }
}
