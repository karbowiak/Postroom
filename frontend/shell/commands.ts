// The app's commands: what its shortcuts (state/shortcuts.ts) and its application menu
// (shell/AppMenu.tsx) run, and when each can run, so a key and its menu item do one thing. The mail
// commands call what the reader toolbar calls: the composer, and the mail actions with their Undo.
import type { MailActionKind } from '../api/types'
import { isStarred, isUnread } from '../data/mail'
import type { Composer } from '../state/composer'
import type { ShortcutId } from '../state/shortcuts'
import type { Spotlight } from '../state/spotlight'
import type { Workspace } from '../state/workspace'
import { openModals } from '../ui/controls'
import { isDesktop } from '../ui/theme'

export function createCommands(workspace: Workspace, composer: Composer, spotlight: Spotlight, showHelp: () => void) {
  const { view, mail, cards, go, panes } = workspace
  /** No dialog covers the page: the page's commands wait while one is open. */
  const idle = () => !openModals()
  const inMail = () => view() === 'mail' && idle()

  /** Whether a message command has messages to act on: the selected ones, else the open one. */
  const hasMessages = () => inMail() && (mail.selected().length > 0 || mail.focusId() !== null)
  /** The open message, which Reply, Reply all and Forward answer. */
  const open = () => inMail() ? mail.activePlacement() : null
  const selectedRows = () => mail.selected().map(id => mail.rowForPlacement(id)).filter(row => row !== undefined)

  /** Files the selection, else the open message, as the reference's filingShortcut. */
  function file(kind: MailActionKind) {
    if (!inMail()) return
    const ids = mail.selected()
    if (ids.length) void mail.act(kind, [...ids])
    else if (mail.focusId() !== null) void mail.act(kind)
  }
  /** Mark as read while any of the messages is unread, else as unread. */
  const readKind = (): 'read' | 'unread' => {
    const rows = selectedRows()
    if (rows.length) return rows.some(row => row.unread) ? 'read' : 'unread'
    const placement = open()
    return placement && isUnread(placement) ? 'read' : 'unread'
  }
  /** Unflag when every message is flagged, else flag. */
  const flagKind = (): 'flag' | 'unflag' => {
    const rows = selectedRows()
    if (rows.length) return rows.every(row => row.starred) ? 'unflag' : 'flag'
    const placement = open()
    return placement && isStarred(placement) ? 'unflag' : 'flag'
  }
  /** An open message in a Junk folder is not junk, as the toolbar's Not junk says; anything else is. */
  const junkKind = (): 'junk' | 'not-junk' => {
    const placement = open()
    if (mail.selected().length || !placement) return 'junk'
    const role = mail.folders.data()?.find(f => f.accountId === placement.accountId && f.path === placement.folder)?.role
    return role === 'junk' ? 'not-junk' : 'junk'
  }
  const answer = (mode: 'reply' | 'reply-all' | 'forward') => {
    const placement = open()
    if (placement) void composer.start(mode, { placementId: placement.placementId, accountId: placement.accountId })
  }
  /** The folder list folds to the mailbox rail on a desktop-wide Mail page. */
  const sidebarAvailable = () => inMail() && isDesktop()

  /** The shortcuts' handlers, by the table's ids. */
  const handlers: Partial<Record<ShortcutId, (keys: string) => void>> = {
    goMail: () => { if (idle()) go('mail') },
    goInbox: () => { if (idle()) mail.chooseMailbox({ kind: 'folder', folder: 'INBOX' }) },
    goAll: () => { if (idle()) mail.chooseMailbox({ kind: 'all' }) },
    goCalendar: () => { if (idle()) go('calendar') },
    goContacts: () => { if (idle()) go('contacts') },
    goSettings: () => { if (idle()) go('settings') },
    toggleSidebar: () => { if (sidebarAvailable()) panes.collapse(!panes.collapsed()) },
    newMessage: () => { if (idle()) void composer.start('new') },
    reply: () => answer('reply'),
    replyAll: () => answer('reply-all'),
    forwardMessage: () => answer('forward'),
    // In the cards Inbox, j and k follow the cards' order (bundles collapsed), as in the reference.
    next: () => { if (inMail()) (cards.active() ? cards.step(1) : mail.step(1)) },
    previous: () => { if (inMail()) (cards.active() ? cards.step(-1) : mail.step(-1)) },
    // Escape clears a selection first, then closes the open message, as in the reference.
    close: () => { if (!inMail()) return; mail.selected().length ? mail.selected.set([]) : mail.close() },
    archive: () => file('archive'),
    trash: () => file('trash'),
    junk: () => file(junkKind()),
    readState: () => file(readKind()),
    flag: () => file(flagKind()),
    // ⌘K opens and closes the spotlight, as in the reference; / only opens it.
    search: keys => {
      if (keys !== '/' && spotlight.open()) spotlight.open.set(false)
      else if (idle()) spotlight.open.set(true)
    },
    help: () => { if (idle()) showHelp() },
  }

  return {
    handlers,
    /** Runs the shortcut `id`'s command, as its key does. */
    run: (id: ShortcutId) => handlers[id]?.(''),
    idle,
    view,
    hasMessages,
    canAnswer: () => !!open(),
    readKind,
    flagKind,
    junkKind,
    sidebar: () => ({ available: sidebarAvailable(), shown: !panes.collapsed() }),
    history: workspace.history,
    navigatePath: workspace.navigatePath,
    go,
  }
}

export type Commands = ReturnType<typeof createCommands>
