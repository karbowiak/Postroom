import { cleanup, computed, Scroll, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ViewRef } from 'nsh/types'
import { dropActionOf } from '../../state/drag'
import folderPlus from '../../assets/icons/folder-plus.svg'
import ellipsis from '../../assets/icons/ellipsis.svg'
import folderPen from '../../assets/icons/folder-pen.svg'
import trash from '../../assets/icons/trash-2.svg'
import { rowActions } from '../../ui/actions'
import panelLeft from '../../assets/icons/panel-left.svg'
import panelLeftClose from '../../assets/icons/panel-left-close.svg'
import panelLeftOpen from '../../assets/icons/panel-left-open.svg'
import chevronDown from '../../assets/icons/chevron-down.svg'
import chevronRight from '../../assets/icons/chevron-right.svg'
import tagIcon from '../../assets/icons/tag.svg'
import { DrawerContext } from '../../state/drawer'
import { Menu, noteTrigger } from '../../ui/controls'
import { Icon } from '../../ui/primitives'
import { FolderDialog } from './FolderDialog'
import type { FolderEdit } from './FolderDialog'
import { mailboxSections, sameMailbox } from '../../data/mailboxes'
import type { MailboxItem, MailboxSection } from '../../data/mailboxes'
import { useWorkspace } from '../../state/workspace'
import { mailboxIcon, mailboxTone } from '../../ui/icons'
import { NavButton } from '../../ui/primitives'
import { isDesktop, isPhone, tokenColor, focusRing } from '../../ui/theme'
import { formatCount, plural } from '../../data/format'
import { lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'

/** A folder's own actions: open, and rename or delete for an account's ordinary folders. */
const folderActions = (item: MailboxItem, open: () => void, edit?: (mode: 'rename' | 'delete') => void) => ({
  title: item.label,
  testID: 'folder-actions-' + item.key,
  groups: [
    [{ id: 'open', label: 'Open', icon: mailboxIcon[item.icon], tone: mailboxTone[item.icon] }],
    [{ id: 'rename', label: 'Rename folder…', icon: folderPen }, { id: 'delete', label: 'Delete folder…', icon: trash, destructive: true }],
  ],
  select: (id: string) => id === 'open' ? open() : edit?.(id as 'rename' | 'delete'),
})

/** What a mailbox's count means: unread mail, messages kept, drafts or mail waiting to send. */
function countWords(item: MailboxItem) {
  const n = item.count ?? 0
  if (item.key === 'drafts') return plural(n, 'draft')
  if (item.key === 'outbox') return plural(n, 'message waiting', 'messages waiting')
  if (['all', 'sent', 'archive'].includes(item.icon)) return plural(n, 'message')
  return `${formatCount(n)} unread`
}

/** "Inbox, Work, 3 unread": a screen reader tells the accounts' Inboxes apart and hears the count. */
export function mailboxAccessibilityLabel(item: MailboxItem, account?: string) {
  return [item.label, account, item.count ? countWords(item) : ''].filter(Boolean).join(', ')
}

function MailboxButton(props: { item: MailboxItem; live?: () => MailboxItem | undefined; account?: string; edit?: (mode: 'rename' | 'delete') => void }) {
  const { mail, drag, paneFocus } = useWorkspace()
  // Archive, Junk, Deleted and an account's own folders take dropped mail.
  let ref: ViewRef | undefined
  const action = dropActionOf(props.item.route)
  if (action) cleanup(drag.register({ key: props.item.key, label: props.item.label, ref: () => ref, action }))
  const live = () => props.live?.() ?? props.item
  const over = () => drag.active()?.over === props.item.key
  const open = () => mail.chooseMailbox(props.item.route)
  const current = () => !mail.searching() && sameMailbox(mail.mailbox(), props.item.route)
  // F6 lands on the open mailbox in the mailbox pane.
  let nav: ViewRef | undefined
  paneFocus.paneStop('sidebar', () => nav, current)
  const { Wrap, openSheet } = rowActions(() => folderActions(props.item, open, props.edit))
  const button = () => <View ref={r => ref = r} testID={'drop-' + props.item.key}
    class={lookClass('rounded-control ' + (over() ? 'bg-primary/15 border border-primary' : drag.active() && action ? 'border border-dashed border-border' : 'border border-transparent'))}><NavButton ref={r => nav = r} testID={'mailbox-' + props.item.key} label={props.item.label} accessibilityLabel={mailboxAccessibilityLabel(live(), props.account)} icon={mailboxIcon[props.item.icon]}
    iconColor={tokenColor(mailboxTone[props.item.icon])}
    selected={current()}
    count={live().count || undefined} press={open} longPress={props.edit && isPhone() ? openSheet : undefined} /></View>
  // Only an account's own folders have actions beyond opening them.
  return props.edit ? <Wrap class="flex-1">{button()}</Wrap> : button()
}

/** The desktop mailbox sidebar: unified mailboxes, then each account's, as the reference MailFolderNav. */
export const useMailboxSections = () => {
  const { mail, status } = useWorkspace()
  // Drafts and Outbox count from GET /api/status `mail.queues`; draft writes invalidate ['status'].
  return () => mailboxSections(mail.folders.data() ?? [], mail.accounts.data() ?? [], status.data())
}

/**
 * The mailbox sections and their folder actions: the desktop sidebar's and the phone drawer's. With
 * `collapse` (the desktop sidebar), a button beside the Inbox folds the sidebar to the mailbox rail.
 */
export function MailboxTree(props: { collapse?: () => void }) {
  const { mail } = useWorkspace()
  const sections = useMailboxSections()
  const baseSections = computed(() => mailboxSections(mail.folders.data() ?? [], mail.accounts.data() ?? []), {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  const findLive = (sectionKey: string, itemKey: string) =>
    sections().find(s => s.key === sectionKey)?.items.find(i => i.key === itemKey)
  const edit = signal<FolderEdit>(null)
  const accountOf = (key: string) => Number(key.replace('account-', ''))
  const newFolder = new Map<string, ViewRef>()
  // An account's section names its mailboxes for screen readers; one account's "Folders" does not.
  const accountName = (section: MailboxSection) => section.key.startsWith('account-') && baseSections().length > 2 ? section.label ?? undefined : undefined
  return <>
    <View class="gap-0.5 pr-1">
      {baseSections().map((section, sectionIndex) => <View class="gap-0.5 mb-4">
        {section.label ? <View class="flex-row items-center ml-2.5 mb-1 min-h-6">
          <Text role="header" accessibilityLevel={3} class="flex-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{section.label}</Text>
          <View role="button" focusable accessibilityLabel={`New folder in ${section.label}`} testID={'new-folder-' + accountOf(section.key)}
            onPress={() => { noteTrigger(newFolder.get(section.key)); edit.set({ mode: 'create', mailAccountId: accountOf(section.key) }) }}
            ref={r => newFolder.set(section.key, r)} class={lookClass(focusRing + ' w-7 h-7 items-center justify-center rounded-control hover:bg-hover')}>
            <Icon src={folderPlus} size={15} />
          </View>
        </View> : null}
        {section.items.map(item => item.icon === 'folder' && item.route.mailAccountId
          ? <View class="flex-row items-center">
            <View class="flex-1"><MailboxButton item={item} live={() => findLive(section.key, item.key)} account={accountName(section)} edit={mode => edit.set({ mode, mailAccountId: item.route.mailAccountId!, folderId: item.folderId, path: item.route.folder })} /></View>
            <Menu label={`Folder actions for ${item.label}`} title={item.label} testID={'folder-menu-' + item.key}
              items={[{ id: 'rename', label: 'Rename folder…', icon: folderPen }, { id: 'delete', label: 'Delete folder…', icon: trash, destructive: true }]}
              select={id => edit.set({ mode: id as 'rename' | 'delete', mailAccountId: item.route.mailAccountId!, folderId: item.folderId, path: item.route.folder })}>
              <View class={lookClass("w-7 h-7 items-center justify-center rounded-control hover:bg-hover")}><Icon src={ellipsis} size={15} /></View>
            </Menu>
          </View>
          : props.collapse && sectionIndex === 0 && item.key === 'inbox'
          ? <View class="flex-row items-center gap-1">
            <View class="flex-1"><MailboxButton item={item} live={() => findLive(section.key, item.key)} account={accountName(section)} /></View>
            <View role="button" focusable testID="sidebar-collapse" accessibilityLabel="Hide the folder list" tooltip={tip('Hide the folder list')}
              onPress={props.collapse} class={lookClass(focusRing + ' w-9 h-9 items-center justify-center rounded-control hover:bg-hover')}>
              <Icon src={panelLeftClose} size={16} />
            </View>
          </View>
          : <MailboxButton item={item} live={() => findLive(section.key, item.key)} account={accountName(section)} />)}
      </View>)}
    </View>
    <ServerKeywords />
    <FolderDialog edit={edit()} close={() => edit.set(null)} />
  </>
}

/**
 * Keywords another mail client set on the server that no tag maps, the reference's collapsed
 * "Server keywords" list: each opens the mail that carries it.
 */
function ServerKeywords() {
  const { mail, api, queries } = useWorkspace()
  const summary = queries.query(() => ['tags', 'summary'], () => api.get('/api/tags/summary'))
  const open = signal(false)
  const keywords = () => summary.data()?.serverKeywords ?? []
  return <>{keywords().length ? <View class="mb-4 pr-1">
    <View role="button" focusable testID="server-keywords" accessibilityLabel="Server keywords" accessibilityState={{ expanded: open() }}
      onPress={() => open.set(!open())} class={lookClass(focusRing + ' flex-row items-center gap-1.5 min-h-7 px-2.5 rounded-control hover:bg-hover')}>
      <Icon src={open() ? chevronDown : chevronRight} size={13} />
      <Text class="text-small text-muted-foreground">Server keywords</Text>
    </View>
    {open() ? <View class="gap-0.5 mt-0.5">
      {keywords().map(item => <NavButton testID={'keyword-' + item.keyword} label={item.keyword} icon={tagIcon} count={item.count}
        selected={!mail.searching() && sameMailbox(mail.mailbox(), { kind: 'keyword', keyword: item.keyword })}
        press={() => mail.chooseMailbox({ kind: 'keyword', keyword: item.keyword })} />)}
    </View> : null}
  </View> : null}</>
}

/** The desktop mailbox sidebar: unified mailboxes, then each account's, as the reference MailFolderNav. */
export function MailboxSidebar() {
  const { panes, paneFocus } = useWorkspace()
  return <View role="navigation" accessibilityLabel="Mailboxes" web={{ element: 'nav' }} onFocusIn={() => paneFocus.focusedPane.set('sidebar')} class="shrink-0">
    <Scroll testID="mailboxes" style={{ width: panes.sidebar() }} class="flex-1"><MailboxTree collapse={() => panes.collapse(true)} /></Scroll>
  </View>
}

/**
 * Between the phone and the desktop widths (from 760pt), the reference's MailFolderRail: the unified
 * mailboxes as icons, and a button that opens the drawer with every folder. On a desktop it stands
 * in for the folded sidebar, and its button unfolds the sidebar.
 */
export function MailboxRail() {
  const { mail, paneFocus, panes } = useWorkspace()
  const drawer = DrawerContext()
  const sections = useMailboxSections()
  const items = () => sections()[0]?.items ?? []
  let railBtn: ViewRef | undefined
  let firstItemRef: ViewRef | undefined
  paneFocus.paneStop('sidebar', () => railBtn ?? firstItemRef)
  return <View testID="mailbox-rail" role="navigation" accessibilityLabel="Mailboxes" web={{ element: 'nav' }} onFocusIn={() => paneFocus.focusedPane.set('sidebar')} class="w-14 shrink-0 items-center gap-1.5 pt-1">
    {isDesktop() ? <View ref={r => { railBtn = r }} role="button" focusable testID="sidebar-expand" accessibilityLabel="Show the folder list" tooltip={tip('Show the folder list', 'right')}
      onPress={() => panes.collapse(false)}
      class={lookClass(focusRing + ' w-11 h-11 items-center justify-center rounded-control hover:bg-hover')}>
      <Icon src={panelLeftOpen} size={18} />
    </View>
    : drawer ? <View ref={r => { railBtn = r }} role="button" focusable testID="rail-folders" accessibilityLabel="Show all folders" tooltip={tip('Show all folders', 'right')}
      onPress={() => { noteTrigger(railBtn); drawer.set(true) }}
      class={lookClass(focusRing + ' w-11 h-11 items-center justify-center rounded-control hover:bg-hover')}>
      <Icon src={panelLeft} size={18} />
    </View> : null}
    {items().map((item, idx) => {
      const active = () => !mail.searching() && sameMailbox(mail.mailbox(), item.route)
      return <View ref={idx === 0 ? r => { firstItemRef = r } : undefined} role="button" focusable testID={'rail-' + item.key} accessibilityLabel={item.label} tooltip={tip(item.label, 'right')} accessibilityState={{ selected: active() }}
        onPress={() => mail.chooseMailbox(item.route)}
        class={lookClass(focusRing + ' ' + ('w-11 h-11 items-center justify-center rounded-control ' + (active() ? 'bg-active' : 'hover:bg-hover')))}>
        <Icon src={mailboxIcon[item.icon]} size={18} color={active() ? tokenColor('primary') : tokenColor(mailboxTone[item.icon])} />
        {/* Only the Inbox's count is unread mail; the others count everything they hold. */}
        {item.key === 'inbox' && item.count ? <View class="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-primary" /> : null}
      </View>
    })}
  </View>
}

/** Below the rail's width, the unified mailboxes sit in the list header. */
export function MailboxStrip() {
  const sections = useMailboxSections()
  const items = () => sections()[0]!.items
  return <Scroll horizontal scrollbar={false}>
    <View class="flex-row gap-1">{items().map(item => <MailboxButton item={item} />)}</View>
  </Scroll>
}
