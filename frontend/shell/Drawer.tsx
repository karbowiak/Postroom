// The navigation drawer below the desktop width, the reference's WorkspaceNavigation slideover: the
// pages, the mailboxes (in Mail), then MCP and Activity, with the account, Settings, the color
// mode and Sign out at the foot. ☰ opens it; so does a swipe from the left edge, which the drawer
// follows under the finger (useEdgeDrawer). A swipe to the left on the open drawer closes it. Its
// state and gestures are in state/drawer.ts.
import { cleanup, effect, keymap, Scroll, untracked, View, windowSize } from 'nsh'
import { Text } from '../ui/text'
import type { ViewRef } from 'nsh/types'
import { primaryViews, secondaryViews, viewLabels } from '../data/types'
import { MailboxTree } from '../features/mail/MailboxSidebar'
import type { DrawerState } from '../state/drawer'
import { checkForUpdates, updatable } from '../state/updates'
import { useWorkspace } from '../state/workspace'
import { Button, ColorModeButton, openModals, recentTrigger, restoreFocus } from '../ui/controls'
import { icon, viewIcon } from '../ui/icons'
import { NavButton } from '../ui/primitives'
import { lookClass } from '../ui/look'
import { scrim } from '../ui/theme'


export function Drawer(props: { drawer: DrawerState }) {
  const workspace = useWorkspace()
  const { view, go, status, settings, route } = workspace
  const d = props.drawer
  const width = () => Math.min(320, Math.round(windowSize().width * 0.86))
  let closeBtn: ViewRef | undefined
  // Choosing a page or a mailbox closes it, as the reference's route watch does.
  effect(() => { route(); untracked(() => { if (d.open()) d.set(false) }) })
  effect(() => {
    if (!d.open()) return
    const opener = recentTrigger()
    untracked(() => openModals.set(openModals() + 1))
    const release = keymap.bind({ escape: () => d.set(false) }, { when: 'always' })
    const focusTimer = setTimeout(() => closeBtn?.focus(), 0)
    cleanup(() => {
      clearTimeout(focusTimer)
      release()
      openModals.set(openModals() - 1)
      restoreFocus(opener)
    })
  })
  /** How far the panel is out: 0 closed, 1 open. */
  const progress = () => {
    const drag = d.drag()
    if (!drag) return d.open() ? 1 : 0
    const travel = drag.opening ? Math.max(0, drag.dx) : Math.min(0, drag.dx)
    return Math.min(1, Math.max(0, (drag.opening ? 0 : 1) + travel / width()))
  }
  const motion = () => d.drag() ? '' : ' transition-all duration-200 ease-out motion-reduce:transition-none'
  const email = () => status.data()?.account?.email || settings.session.data()?.user?.email || ''
  const link = (name: (typeof primaryViews)[number] | (typeof secondaryViews)[number]) =>
    <NavButton testID={'drawer-' + name} label={viewLabels[name]} icon={viewIcon[name]} selected={view() === name} press={() => go(name)} />
  return <>{d.shown() ? <View class="absolute inset-0" testID="drawer">
    <View role="button" focusable={false} accessibilityLabel="Close navigation" onPress={() => d.set(false)}
      class={lookClass('absolute inset-0 ' + scrim.sheet + motion())} style={{ ...scrim.style, opacity: progress() }} />
    <View role="dialog" accessibilityLabel="Navigation" {...d.panel}
      class={lookClass('absolute top-0 bottom-0 left-0 bg-background border-r border-border shadow-2xl pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]' + motion())}
      style={{ width: width(), transform: [{ translateX: (progress() - 1) * width() }] }}>
      <View class="flex-row items-center h-12 pl-4 pr-1.5">
        <Text class="flex-1 text-title font-semibold text-foreground-strong">Postroom</Text>
        <Button ref={ref => { closeBtn = ref }} icon={icon.close} variant="ghost" tone="neutral" accessibilityLabel="Close navigation" testID="drawer-close" press={() => d.set(false)} />
      </View>
      <Scroll class="flex-1"><View class="gap-0.5 px-2.5 pb-4">
        {primaryViews.map(link)}
        {view() === 'mail' ? <View class="mt-4">
          <Text class="ml-2.5 mb-1.5 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">Mailboxes</Text>
          <MailboxTree />
        </View> : <View class="h-4" />}
        <View class="h-px bg-border my-2" />
        {/* Settings sits at the foot beside the color mode and Sign out, always in reach. */}
        {secondaryViews.filter(name => name !== 'settings').map(link)}
      </View></Scroll>
      <View class="flex-row items-center gap-1 h-14 pl-4 pr-1.5 border-t border-border">
        <Text class="flex-1 text-small text-muted-foreground truncate">{email()}</Text>
        {/* The mode is saved through appearance, so Settings → Appearance agrees. */}
        <Button icon={viewIcon.settings} variant={view() === 'settings' ? 'soft' : 'ghost'} tone={view() === 'settings' ? 'primary' : 'neutral'}
          accessibilityLabel="Settings" testID="drawer-settings" press={() => go('settings')} />
        <ColorModeButton testID="drawer-color-mode" press={next => settings.appearance.setMode(next)} />
        {updatable() ? <Button icon={icon.refresh} variant="ghost" tone="neutral" accessibilityLabel="Check for updates"
          testID="drawer-updates" press={() => void checkForUpdates()} /> : null}
        <Button icon={icon.logOut} variant="ghost" tone="neutral" accessibilityLabel="Sign out"
          press={() => void workspace.signOut()} />
      </View>
    </View>
  </View> : null}</>
}
