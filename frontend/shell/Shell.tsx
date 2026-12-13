import { cleanup, effect, keymap, platform, signal, untracked, View } from 'nsh'
import { Text } from '../ui/text'
import type { ImageAsset, MouseEvent, ViewRef } from 'nsh/types'
import { HistorySwipes, Trackpad } from 'postroom-native'
import { scrollSwipes, swipeHistory } from './swipe'
import brain from '../assets/icons/brain-circuit.svg'
import database from '../assets/icons/database.svg'
import { primaryViews, viewLabels } from '../data/types'
import { AccountMenu } from './AccountMenu'
import { DesktopApp } from './DesktopApp'
import type { WorkspaceView } from '../data/routes'
import { ActivityPage } from '../features/activity/ActivityPage'
import { CalendarPage } from '../features/calendar/CalendarPage'
import { ContactsPage } from '../features/contacts/ContactsPage'
import { ComposerContext, createComposer, useComposer } from '../state/composer'
import compose from '../assets/icons/square-pen.svg'
import { ComposerModal } from '../features/mail/ComposerModal'
import { MailPage } from '../features/mail/MailPage'
import { McpPage } from '../features/mcp/McpPage'
import { SettingsPage } from '../features/settings/SettingsPage'
import { bindShortcuts } from '../state/shortcuts'
import { useWorkspace } from '../state/workspace'
import { Button, noteTrigger, openModals } from '../ui/controls'
import { icon, viewIcon } from '../ui/icons'
import { Dot, Icon, NavButton } from '../ui/primitives'
import { color, elevation, glowImage, hasRail, isDesktop, isPhone, focusRing } from '../ui/theme'
import { SearchField, SpotlightContext, useSpotlight } from './search'
import { SpotlightDialog } from './Spotlight'
import { createSpotlight } from '../state/spotlight'
import { ShortcutHelp } from './ShortcutHelp'
import { Toasts } from './Toasts'
import { Drawer } from './Drawer'
import { createDrawer, DrawerContext } from '../state/drawer'
import type { DrawerState } from '../state/drawer'
import menu from '../assets/icons/menu.svg'
import { useMailTitle, useReaderSteps } from '../state/mailNav'
import { WindowBar } from './titleBar'
import { formatCount } from '../data/format'
import { lookClass } from '../ui/look'
import { tip } from '../ui/tooltip'

/** The phone's one bar. */
const topBarHeightPhone = 48

function ViewButton(props: { view: WorkspaceView }) {
  const { view, go } = useWorkspace()
  return <NavButton testID={'nav-' + props.view} label={viewLabels[props.view]} icon={viewIcon[props.view]} selected={view() === props.view}
    iconOnly={!isDesktop() && props.view !== view()} press={() => go(props.view)} />
}

/** A 44pt icon button of the phone's top bar. */
function BarIcon(props: { icon: ImageAsset; label: string; press: () => void; selected?: boolean; disabled?: boolean; testID?: string }) {
  let ref: ViewRef | undefined
  return <View ref={r => ref = r} role="button" focusable={!props.disabled} disabled={props.disabled} testID={props.testID} accessibilityLabel={props.label} accessibilityState={{ selected: !!props.selected, disabled: !!props.disabled }}
    onPress={props.disabled ? undefined : () => { noteTrigger(ref); props.press() }} class={lookClass(focusRing + ' ' + ('w-11 h-11 items-center justify-center rounded-control ' + (props.selected ? 'bg-active' : 'active:bg-hover') + (props.disabled ? ' opacity-40' : '')))}>
    <Icon src={props.icon} size={20} color={props.selected ? color.accent : undefined} />
  </View>
}

/**
 * The phone's one 48pt bar (the reference below 700pt): ☰, the page's title, Mail, Calendar and
 * Contacts as icons, then search. Reading a message, ☰ becomes Back and the pages give way to
 * Previous and Next. MCP, Activity, Settings, the color mode and Sign out are in the drawer.
 */
function PhoneBar(props: { drawer: DrawerState }) {
  const { view, go, mail } = useWorkspace()
  const spotlight = useSpotlight()
  const mailTitle = useMailTitle()
  // The reader's own steps: the cards in the cards Inbox, off at the list's ends.
  const steps = useReaderSteps()
  const reading = () => view() === 'mail' && mail.readerId() !== null
  const title = () => view() === 'mail' ? mailTitle() : viewLabels[view()]
  return <WindowBar outer="border-b border-border" inner="px-1" height={topBarHeightPhone}>
    {reading()
      ? <BarIcon icon={icon.back} label="Back to messages" testID="phone-back" press={mail.close} />
      : <BarIcon icon={menu} label={view() === 'mail' ? 'Open navigation and folders' : 'Open navigation'} testID="drawer-open" press={() => props.drawer.set(true)} />}
    <Text testID="page-title" class="flex-1 min-w-0 px-1 truncate text-title font-semibold text-foreground-strong">{title()}</Text>
    {reading()
      ? <><BarIcon icon={icon.up} label="Previous message" disabled={!steps.canStep(-1)} press={() => steps.step(-1)} />
        <BarIcon icon={icon.down} label="Next message" disabled={!steps.canStep(1)} press={() => steps.step(1)} /></>
      : primaryViews.map(name => <BarIcon testID={'nav-' + name} icon={viewIcon[name]} label={viewLabels[name]} selected={view() === name} press={() => go(name)} />)}
    <BarIcon icon={icon.search} label="Search your archive" testID="phone-search" press={() => spotlight.open.set(true)} />
  </WindowBar>
}

/**
 * The reference's top bar: primary views, archive search, New mail and the account menu (the
 * secondary views, the color mode and Sign out). Below the desktop width ☰ opens the drawer, which has them.
 */
function TopBar(props: { drawer: DrawerState }) {
  const composer = useComposer()
  // A component runs once: the choice between the bars sits in an expression, so it follows the width.
  const { chrome } = useWorkspace()
  // The search centers on the window: the two sides grow alike, and the side away from the window
  // controls starts as wide as their padding. A side wider than its half moves the search over.
  const insets = signal({ left: 0, right: 0 })
  // On a phone the bar slides away while a list scrolls down (state/chrome.ts).
  return <>{isPhone() ? <View class={lookClass("overflow-hidden transition-all duration-200 ease-out motion-reduce:transition-none")} style={{ height: chrome.hidden() ? 0 : topBarHeightPhone }}>
    <PhoneBar drawer={props.drawer} />
  </View> : <WindowBar outer="border-b border-border" inner="px-4 gap-1" insets={(left, right) => {
    if (left !== insets().left || right !== insets().right) insets.set({ left, right })
  }}>
    <View testID="top-bar-start" class="flex-1 flex-row items-center gap-1" style={{ flexBasis: Math.max(0, insets().right - insets().left) }}>
      {isDesktop() ? null : <BarIcon icon={menu} label="Open navigation" testID="drawer-open" press={() => props.drawer.set(true)} />}
      {primaryViews.map(name => <ViewButton view={name} />)}
    </View>
    <SearchField class="flex-1 min-w-[240px] max-w-[500px] mx-3" />
    <View testID="top-bar-end" class="flex-1 flex-row items-center justify-end gap-1" style={{ flexBasis: Math.max(0, insets().left - insets().right) }}>
      <Button label={isDesktop() ? 'New mail' : undefined} icon={compose} accessibilityLabel="Compose message" testID="compose" class="mr-2"
        press={() => composer.open('new')} />
      {isDesktop() ? <AccountMenu /> : null}
    </View>
  </WindowBar>}</>
}

/** What a mail drag carries, beside the pointer (state/drag.ts). */
function DragLabel() {
  const { drag } = useWorkspace()
  return <>{drag.active() ? <View testID="drag-label" class={lookClass('absolute flex-row items-center gap-2 h-8 px-3 rounded-control bg-card border border-border ' + elevation.floating())}
    style={{ left: drag.active()!.x + 14, top: drag.active()!.y + 10, pointerEvents: 'none', maxWidth: 280 }}>
    <Icon src={icon.mail} size={14} color={color.accent} />
    <Text class="text-small font-medium text-foreground-strong truncate">{drag.active()!.label}</Text>
  </View> : null}</>
}

/** One status: its dot's color says how it is (the label says it too), its hint says more. */
function StatusItem(props: { label: string; dot?: string; icon?: ImageAsset; spin?: boolean; hint?: string; testID?: string; bare?: boolean }) {
  return <View testID={props.testID} tooltip={tip(props.hint)} accessibilityLabel={props.bare ? undefined : props.label}
    accessibilityDescription={props.bare ? undefined : props.hint} accessible={!props.bare}
    class="flex-row items-center gap-1.5">
    {props.icon
      ? <View testID={props.testID ? props.testID + '-icon' : undefined} accessibilityLabel={props.spin ? 'Syncing' : undefined} class={lookClass(props.spin ? 'animate-spin motion-reduce:animate-none' : '')}><Icon src={props.icon} size={12} /></View>
      : <Dot tone={props.dot ?? 'bg-primary'} size={6} />}
    <Text class="text-meta text-muted-foreground">{props.label}</Text>
  </View>
}

/** Job kinds that sync mail, and those that sync calendars and contacts (GET /api/status `recentJobs`). */
const mailSyncKinds = ['sync_imap', 'sync_inbox']
const groupwareSyncKinds = ['sync_dav']

/**
 * The reference's AccountNotices: without a mailbox, a band under the top bar on the pages other
 * than Mail (which says so in its own list) and Settings (where the mailbox is connected).
 */
function AccountNotice() {
  const { status, view, navigatePath } = useWorkspace()
  const shown = () => status.data()?.mail.accounts === 0 && view() !== 'mail' && view() !== 'settings'
  return <>{shown() ? <View testID="account-notice" accessibilityLiveRegion="polite" class="flex-row flex-wrap items-center justify-center gap-x-3 gap-y-1.5 px-4 py-2 bg-primary/10 border-b border-primary/30">
    <Icon src={icon.plug} size={14} color={color.accent} />
    <Text class="text-small text-foreground">Connect your mailbox to start indexing your mail.</Text>
    <Button label="Connect mailbox" icon={icon.plus} size="sm" testID="account-notice-connect" press={() => navigatePath('/settings/accounts')} />
  </View> : null}</>
}

/**
 * The reference's status bar (WorkspaceStatusBar.vue), from GET /api/status. Phones leave it out:
 * status lives on the Activity page there, and the bar would only take height (postroom.css).
 */
function StatusBar() {
  const { status, go } = useWorkspace()
  const s = () => status.data()
  const running = (kinds: string[]) => (s()?.recentJobs ?? []).some(job => job.state === 'running' && kinds.includes(job.kind))
  const noMailbox = () => !!s() && !s()!.mail.accounts
  const mailFailed = () => {
    const mail = s()?.mail
    return !!mail && (mail.live.state === 'disconnected' || mail.mailAccounts.some(account => account.lastSyncFailed))
  }
  const mailLabel = () => {
    const mail = s()?.mail
    if (!mail) return 'Mail connecting'
    if (!mail.accounts) return 'No mailbox'
    return mail.live.idling ? 'Mail live' : mail.live.state === 'polling' ? 'Mail polling' : mail.live.connected ? 'Mail connected' : `Mail ${mail.live.state ?? 'connecting'}`
  }
  const mailHint = () => {
    const mail = s()?.mail
    if (!mail) return undefined
    if (!mail.accounts) return 'Connect a mailbox in Settings → Accounts'
    const failed = mail.mailAccounts.filter(account => account.lastSyncFailed).map(account => account.label || account.email)
    return `IMAP: ${mail.live.state ?? 'connecting'}${failed.length ? ` · Last sync failed: ${failed.join(', ')}` : ''}. Inbox and viewed folders listen for changes; all folders reconcile every five minutes.`
  }
  // Healthy items take the accent, as the reference's .status-dot; busy is yellow, errors red, idle muted.
  const mailDot = () => noMailbox() || !s() ? 'bg-muted-foreground' : mailFailed() ? 'bg-c-red' : s()!.mail.live.idling ? 'bg-primary' : 'bg-c-yellow'
  const groupware = () => {
    const g = s()?.groupware
    // The reference names the provider; a Nextcloud-linked service is "Nextcloud".
    const name = g?.services.some(service => service.nextcloudAccountId != null) ? 'Nextcloud' : 'Groupware'
    if (!g?.configured) return { label: `${name} not connected`, dot: 'bg-muted-foreground', hint: 'Connect calendars and contacts in Settings → Accounts' }
    if (running(groupwareSyncKinds)) return { label: `${name} syncing`, dot: 'bg-c-yellow', hint: 'Refreshing calendars and contacts' }
    const failed = g.services.filter(service => service.lastSyncFailed)
    if (failed.length) return { label: `${name} error`, dot: 'bg-c-red', hint: `Last sync failed: ${[...new Set(failed.map(service => service.label))].join(', ')}` }
    return g.ready ? { label: `${name} synced`, dot: 'bg-primary', hint: undefined } : { label: `${name} waiting`, dot: 'bg-c-yellow', hint: 'Waiting for the first sync' }
  }
  const queued = () => {
    const q = s()?.embeddings.queue
    return q ? q.queued + q.running + q.retry : 0
  }
  const mailSyncing = () => running(mailSyncKinds)
  return <>{!hasRail() ? null : <View testID="status-bar" role="region" accessibilityLabel="Status" class="flex-row items-center h-8 px-3 gap-4 border-t border-border">
    <StatusItem testID="status-mail" label={mailLabel()} dot={mailDot()} hint={mailHint()} />
    <StatusItem testID="status-groupware" label={groupware().label} dot={groupware().dot} hint={groupware().hint} />
    {noMailbox() ? null : <>
      <StatusItem testID="status-mails" icon={mailSyncing() ? icon.refresh : database} spin={mailSyncing()} hint={mailSyncing() ? 'Syncing mail' : undefined}
        label={`${formatCount(s()?.mail.indexedMessages)} / ${formatCount(s()?.mail.remoteMessages)} mails`} />
      <View class={focusRing + ' rounded-[4px]'} role="button" focusable testID="status-embeddings" tooltip={tip('Open Activity')}
        accessibilityLabel={`Semantic index: ${formatCount(s()?.embeddings.queue.done)} embedded, ${formatCount(queued())} queued` + (s()?.embeddings.queue.failed ? `, ${s()!.embeddings.queue.failed} failed` : '')}
        accessibilityHint="Opens Activity" onPress={() => go('activity')}>
        <StatusItem bare icon={brain} label={`${formatCount(s()?.embeddings.queue.done)} embedded · ${formatCount(queued())} queued` + (s()?.embeddings.queue.failed ? ` · ${s()!.embeddings.queue.failed} failed` : '')} />
      </View>
    </>}
    <StatusItem testID="status-mcp" label={s()?.mcp.enabled === false ? 'MCP off' : 'MCP ready'} dot={s()?.mcp.enabled === false ? 'bg-muted-foreground' : 'bg-primary'}
      hint={s()?.mcp.enabled === false ? 'Turn on MCP access in Settings → MCP access' : undefined} />
  </View>}</>
}

function Page() {
  const { view } = useWorkspace()
  const current = () => view()
  return <>
    {current() === 'mail' ? <MailPage /> : null}
    {current() === 'calendar' ? <CalendarPage /> : null}
    {current() === 'contacts' ? <ContactsPage /> : null}
    {current() === 'mcp' ? <McpPage /> : null}
    {current() === 'activity' ? <ActivityPage /> : null}
    {current() === 'settings' ? <SettingsPage /> : null}
  </>
}

export function Shell() {
  const workspace = useWorkspace()
  const { view, mail, cards, go } = workspace
  const composer = createComposer(workspace)
  const spotlight = createSpotlight(workspace)
  const help = signal(false)
  // The spotlight counts as an open dialog, so Escape and the mail keys leave the page beneath alone.
  effect(() => {
    if (!spotlight.open()) return
    untracked(() => openModals.set(openModals() + 1))
    cleanup(() => openModals.set(openModals() - 1))
  })
  /** Delete and ! file the selection, else the open message, as the reference's filingShortcut. */
  const file = (kind: 'trash' | 'junk') => () => {
    if (view() !== 'mail' || openModals()) return
    const ids = mail.selected()
    if (ids.length) void mail.act(kind, [...ids])
    else if (mail.focusId() !== null) void mail.act(kind)
  }
  // `?`, `/` and `!` also go by the character typed, on the page's outermost view (bindShortcuts).
  const typedKeys = bindShortcuts({
    goInbox: () => { if (!openModals()) mail.chooseMailbox({ kind: 'folder', folder: 'INBOX' }) },
    goAll: () => { if (!openModals()) mail.chooseMailbox({ kind: 'all' }) },
    goCalendar: () => { if (!openModals()) go('calendar') },
    goContacts: () => { if (!openModals()) go('contacts') },
    goSettings: () => { if (!openModals()) go('settings') },
    // In the cards Inbox, j and k follow the cards' order (bundles collapsed), as in the reference.
    next: () => { if (!openModals() && view() === 'mail') (cards.active() ? cards.step(1) : mail.step(1)) },
    previous: () => { if (!openModals() && view() === 'mail') (cards.active() ? cards.step(-1) : mail.step(-1)) },
    // Escape clears a selection first, then closes the open message, as in the reference.
    close: () => { if (view() !== 'mail' || openModals()) return; mail.selected().length ? mail.selected.set([]) : mail.close() },
    // ⌘K opens and closes the spotlight, as in the reference; / only opens it.
    search: keys => {
      if (keys === 'mod+k') {
        if (spotlight.open()) spotlight.open.set(false)
        else if (!openModals()) spotlight.open.set(true)
      } else if (!openModals()) {
        spotlight.open.set(true)
      }
    },
    trash: file('trash'),
    junk: file('junk'),
    help: () => { if (!openModals()) help.set(true) },
  })
  const drawer = createDrawer()
  // A new page, mailbox or message brings the phone's chrome back.
  effect(() => { workspace.route(); untracked(() => workspace.chrome.show()) })
  // Back and Forward on the desktops: the mouse's side buttons, the trackpad's page swipe and ⌘[ / ⌘].
  // The system's page swipe (three fingers on macOS) comes through HistorySwipes, for the whole
  // window; a two-finger scroll swipes too where the system's setting says so. A browser's own
  // buttons and swipes move through its history of addresses instead (platform/address.ts). Over a
  // message's web view its bridge reports the buttons, keys and scroll swipes (MessageBody).
  const native = platform.os !== 'web'
  if (native) keymap.bind({ 'mod+[': () => workspace.history.back(), 'mod+]': () => workspace.history.forward() })
  const mouseHistory = (e: MouseEvent) => {
    if (e.button === 'back') workspace.history.back()
    else if (e.button === 'forward') workspace.history.forward()
  }
  const swipe = swipeHistory(() => workspace.history.back(), () => workspace.history.forward())
  if (native) void Trackpad.swipesFromScrolls().then(on => scrollSwipes.set(on), () => scrollSwipes.set(false))
  return <DrawerContext.Provider value={drawer}><SpotlightContext.Provider value={spotlight}><ComposerContext.Provider value={composer}><View {...drawer.edge} onKeyDown={typedKeys} onMouseUp={native ? mouseHistory : undefined} onWheel={native && scrollSwipes() ? swipe : undefined} class="flex-1 bg-background text-foreground font-sans pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]" style={{ backgroundImage: glowImage() }}>
    <TopBar drawer={drawer} />
    <AccountNotice />
    {/* A phone's views run edge to edge below the bar, without a card frame. */}
    <View class={'flex-1 flex-row min-h-0 ' + (isPhone() ? '' : 'p-3 gap-3')}>
      <Page />
    </View>
    <StatusBar />
    {isDesktop() ? null : <Drawer drawer={drawer} />}
    <DragLabel />
    <DesktopApp />
    <ComposerModal />
    <SpotlightDialog spotlight={spotlight} help={() => help.set(true)} />
    <ShortcutHelp open={help()} close={() => help.set(false)} />
    <Toasts />
    {native ? <HistorySwipes onBack={() => workspace.history.back()} onForward={() => workspace.history.forward()} /> : null}
  </View></ComposerContext.Provider></SpotlightContext.Provider></DrawerContext.Provider>
}
