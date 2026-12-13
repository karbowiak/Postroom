// A message's right-click menu (desktops and the web) and action sheet (phones), the reference's
// message context menu: open and reply, read state and flag, filing, delete. When the message is
// part of a selection of several, the filing and state actions act on the whole selection.
import { useWorkspace } from '../../state/workspace'
import { rowActions } from '../../ui/actions'
import { mailActionLooks } from './actionLooks'
import { useComposer } from '../../state/composer'

/** What the menu needs of a message; classic rows and cards both have it. */
export interface MessageFacts {
  id: number
  placementId: number
  subject: string
  sender: string
  unread: boolean
  starred: boolean
  mailAccountId: number
  folder?: string
}

/**
 * Which read and flag states occur among `rows` (a selection's messages; one the list no longer
 * holds counts as neither): an action applies when any message is in the state it changes. With
 * none known, every action applies.
 */
export function selectionStates(rows: ({ unread: boolean; starred: boolean } | undefined)[]) {
  const known = rows.filter((row): row is { unread: boolean; starred: boolean } => !!row)
  if (!known.length) return { unread: true, read: true, flagged: true, unflagged: true }
  return {
    unread: known.some(row => row.unread),
    read: known.some(row => !row.unread),
    flagged: known.some(row => row.starred),
    unflagged: known.some(row => !row.starred),
  }
}

export function useMessageActions() {
  const { mail } = useWorkspace()
  const composer = useComposer()
  const reply = (m: MessageFacts, mode: 'reply' | 'reply-all' | 'forward') =>
    composer.open(mode, { placementId: m.placementId, accountId: m.mailAccountId })

  return (message: () => MessageFacts) => {
    /** The selection when this placement is in it, else the placement alone. */
    const targets = () => mail.selected().includes(message().placementId) && mail.selected().length > 1 ? mail.selected() : [message().placementId]
    const role = () => mail.folders.data()?.find(f => f.accountId === message().mailAccountId && f.path === message().folder)?.role
    return rowActions(() => {
      const many = targets().length > 1
      const count = many ? ` ${targets().length} messages` : ''
      const m = message()
      // A selection offers what applies to any of its messages, not only to the one pressed.
      const states = many ? selectionStates(targets().map(id => mail.rowForPlacement(id))) : { unread: m.unread, read: !m.unread, flagged: m.starred, unflagged: !m.starred }
      return {
        title: many ? `${targets().length} selected messages` : m.subject || '(No subject)',
        subtitle: many ? undefined : m.sender,
        testID: 'message-actions-' + m.id,
        groups: [
          [
            !many && { id: 'open', ...mailActionLooks.open },
            !many && { id: 'reply', ...mailActionLooks.reply },
            !many && { id: 'reply-all', ...mailActionLooks.replyAll },
            !many && { id: 'forward', ...mailActionLooks.forward },
          ],
          [
            states.unread && { id: 'read', label: 'Mark' + count + ' read', icon: mailActionLooks.read.icon, tone: mailActionLooks.read.tone },
            states.read && { id: 'unread', label: 'Mark' + count + ' unread', icon: mailActionLooks.unread.icon, tone: mailActionLooks.unread.tone },
            states.unflagged && { id: 'flag', label: 'Flag' + count, icon: mailActionLooks.flag.icon, tone: mailActionLooks.flag.tone },
            states.flagged && { id: 'unflag', label: many ? 'Remove flag from' + count : mailActionLooks.unflag.label, icon: mailActionLooks.unflag.icon, tone: mailActionLooks.unflag.tone },
            !many && { id: 'select', label: mail.selected().includes(m.placementId) ? 'Deselect' : 'Select', icon: mailActionLooks.select.icon },
          ],
          [
            { id: 'archive', label: 'Archive' + count, icon: mailActionLooks.archive.icon, tone: mailActionLooks.archive.tone },
            role() === 'junk' ? { id: 'not-junk', ...mailActionLooks.notJunk } : { id: 'junk', label: 'Move' + count + ' to Junk', icon: mailActionLooks.junk.icon, tone: mailActionLooks.junk.tone },
          ],
          [{ id: 'trash', label: 'Delete' + count, icon: mailActionLooks.trash.icon, destructive: true }],
        ],
        select: (id: string) => {
          const ids = targets()
          if (id === 'open') mail.open(m.id, m.placementId)
          else if (id === 'reply' || id === 'reply-all' || id === 'forward') reply(m, id)
          else if (id === 'select') mail.toggleSelected(m.placementId)
          else void mail.act(id as 'read' | 'unread' | 'flag' | 'unflag' | 'archive' | 'junk' | 'not-junk' | 'trash', ids)
        },
      }
    })
  }
}
