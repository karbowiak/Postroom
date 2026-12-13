import { computed, keymap, View } from 'nsh'
import { BulkBar } from './BulkBar'
import { useWorkspace } from '../../state/workspace'
import { hasRail, isDesktop, isPhone } from '../../ui/theme'
import { MailboxRail, MailboxSidebar } from './MailboxSidebar'
import { MessageList } from './MessageList'
import { Reader } from './Reader'
import { ComposeFab } from './ComposeFab'
import { QueueView } from './QueueView'
import { FilesView } from './FilesView'
import { PaneResizer } from '../../ui/PaneResizer'
import { paneLimits } from '../../state/panes'

/**
 * From 1180pt: mailboxes, list and reader side by side. From 700pt:
 * list and reader. On a phone, the list, or the reader once a message is open.
 */
export function MailPage() {
  const { mail, cards, panes, paneFocus } = useWorkspace()
  const reading = computed(() => mail.readerId() !== null)
  const railShows = computed(() => !isDesktop() && hasRail())
  const showList = computed(() => !isPhone() || !reading())
  const showReader = computed(() => !isPhone() || reading())
  const showFab = computed(() => isPhone() && !reading() && !mail.queue() && !mail.files())
  const mode = computed(() => mail.files() ? 'files' : mail.queue() ? 'queue' : 'mail')
  const hasSelection = computed(() => mail.selected().length > 0)
  // From 700pt the panes are separated by drag handles (which give the gap); a phone shows one pane.
  const resizer = (pane: 'sidebar' | 'list', label: string) => <PaneResizer testID={'resize-' + pane} label={label}
    width={panes[pane]} min={paneLimits[pane].min} max={paneLimits[pane].max}
    set={width => panes.set(pane, width)} reset={() => panes.reset(pane)} />
  keymap.bind('mod+a', () => cards.active() ? cards.selectAll() : mail.selectAll(), { when: 'notEditing' })
  // F6 and Shift+F6 step the keyboard focus between the mailboxes, the messages and the message.
  keymap.bind({ f6: () => { paneFocus.cyclePane(1) }, 'shift+f6': () => { paneFocus.cyclePane(-1) } }, { when: 'always' })
  return <View testID="mail-page" class={'flex-1 min-w-0 ' + (isPhone() ? '' : 'gap-3')}>
    {hasSelection() ? <BulkBar /> : null}
    <View class="flex-1 flex-row min-h-0">
      {isDesktop() && !panes.collapsed() ? <><MailboxSidebar />{resizer('sidebar', 'Resize the folder list')}</>
        : isDesktop() || railShows() ? <MailboxRail /> : null}
      {mode() === 'files' ? <FilesView /> : mode() === 'queue' ? <QueueView queue={mail.queue()!} /> : <>
        {showList() ? <MessageList /> : null}
        {isPhone() ? null : resizer('list', 'Resize the message list')}
        {showReader() ? <Reader /> : null}
      </>}
    </View>
    {showFab() ? <ComposeFab /> : null}
  </View>
}
