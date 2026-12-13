// Android's back button and back gesture. Dialogs, sheets and menus close themselves first (nsh
// gives them the press before `BackHandler`); then back steps out of what is open, innermost
// first, as the system's own mail app does: the drawer, a selection, the open message, a contact,
// a settings section or an event, then another mailbox or page to the Inbox. At the Inbox with
// nothing open it leaves the app.
import type { DrawerState } from '../state/drawer'
import type { Workspace } from '../state/workspace'

/** The Inbox of every account, without a tag filter, search or tab: where back leaves the app. */
function atInbox(workspace: Workspace) {
  const { mail } = workspace
  const box = mail.mailbox()
  return box.kind === 'folder' && (box.folder ?? 'INBOX') === 'INBOX' && !box.mailAccountId && !box.tagId
    && !mail.search().trim() && mail.tab() === 'all'
}

/** Takes one step back; false when there is nothing left to step out of, so the app exits. */
export function stepBack(workspace: Workspace, drawer: DrawerState): boolean {
  const { mail, contacts, settings, calendar, view } = workspace
  if (drawer.open()) { drawer.set(false); return true }
  switch (view()) {
    case 'mail':
      if (mail.hasSelection()) { mail.selected.set([]); return true }
      if (mail.readerId() !== null) { mail.close(); return true }
      if (atInbox(workspace)) return false
      mail.chooseMailbox({ kind: 'folder', folder: 'INBOX' })
      return true
    case 'contacts':
      if (contacts.activeId() !== null) { contacts.close(); return true }
      break
    case 'settings':
      if (settings.segment() !== '') { settings.open(''); return true }
      break
    case 'calendar':
      if (calendar.entityId()) { calendar.closePeek(); return true }
      break
  }
  workspace.go('mail')
  return true
}
