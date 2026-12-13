// Shared mail header/reader navigation computations used by both the shell bar and mail views.
import { mailboxTitle } from '../data/mailboxes'
import { useWorkspace } from './workspace'

/** The list's title: the search, the tag filter's tag or the mailbox (also the phone bar's title). */
export function useMailTitle() {
  const { mail } = useWorkspace()
  const activeTag = () => (mail.tags.data() ?? []).find(t => t.id === mail.mailbox().tagId)
  return () => mail.searching() ? 'Search results' : activeTag()?.name ?? mailboxTitle(mail.mailbox(), mail.accounts.data())
}

/** The messages the reader steps through: the cards in the cards Inbox, else the classic list. */
export function useReaderSteps() {
  const { mail } = useWorkspace()
  const rows = () => mail.activeRows()
  const at = () => {
    const pid = mail.focusPlacementId()
    return pid !== null ? rows().findIndex(m => m.placementId === pid) : rows().findIndex(m => m.id === mail.focusId())
  }
  return {
    step: (delta: number) => mail.step(delta),
    /** Previous and Next turn off at the list's ends, as in the reference. */
    canStep: (delta: number) => {
      const index = at()
      return rows().length > 0 && (index < 0 || (delta < 0 ? index > 0 : index < rows().length - 1))
    },
  }
}
