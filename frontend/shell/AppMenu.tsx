// The application menu: macOS's menu bar, and on Windows and Linux a bar of the same menus in the top
// bar (`AppMenuBar`, nsh/base MenuBar), since the window's own title bar, where Windows shows it, is
// hidden. Every item runs what its shortcut runs (shell/commands.ts) and shows the shortcut table's
// key (state/shortcuts.ts); the keymap binds those keys, and takes a key before the menu does, so
// nothing runs twice.
import { cleanup, effect, openUrl, platform, View } from 'nsh'
import { MenuBar } from 'nsh/base'
import { currentWindow, isAvailable, Menu } from 'nsh/desktop'
import type { MenuItem } from 'nsh/desktop'
import type { KeyStyle } from '../data/keys'
import type { WorkspaceView } from '../data/routes'
import { viewLabels } from '../data/types'
import { menuShortcut } from '../state/shortcuts'
import type { ShortcutId } from '../state/shortcuts'
import { checkForUpdates, updatable } from '../state/updates'
import { popupClass } from '../ui/actions'
import { lookClass } from '../ui/look'
import { focusRing, isDesktop } from '../ui/theme'
import type { Commands } from './commands'
import { keepInTray } from './DesktopApp'

export const documentationUrl = 'https://github.com/karbowiak/Postroom/blob/main/docs/index.md'
export const issuesUrl = 'https://github.com/karbowiak/Postroom/issues'

type DesktopOs = 'macos' | 'windows' | 'linux'
const desktopOs = (): DesktopOs | null => isAvailable && (platform.os === 'macos' || platform.os === 'windows' || platform.os === 'linux') ? platform.os : null

/** What the menu does outside the workspace: the window, updates and links. */
export interface AppMenuHost {
  os: DesktopOs
  /** The app updates itself (a native app; the server updates the web app). */
  updatable: boolean
  checkForUpdates: () => void
  /** As the window's close button: hides it while the tray keeps the app, else closes it. */
  closeWindow: () => void
  openUrl: (url: string) => void
}

const separator: MenuItem = { type: 'separator' }

/**
 * The application menu for `os`, from the commands' state now (call it again as that changes). On
 * macOS: the app menu (About, Check for Updates…, Settings…, Hide, Quit), File, Edit, View, Message,
 * Window and Help, as Mac apps have them. Windows and Linux have no app menu: Settings and the
 * platform's Quit (Exit) end File, and Check for Updates… and About end Help.
 */
export function appMenu(commands: Commands, host: AppMenuHost): MenuItem[] {
  const mac = host.os === 'macos'
  const style: KeyStyle = mac ? 'apple' : 'pc'
  const idle = commands.idle()
  const messages = commands.hasMessages()
  const answer = commands.canAnswer()
  const sidebar = commands.sidebar()
  /** An item that runs shortcut `id`'s command and shows its key. */
  const command = (label: string, id: ShortcutId, enabled: boolean): MenuItem =>
    ({ label, shortcut: menuShortcut(id, style), disabled: !enabled, onSelect: () => commands.run(id) })
  const settings = command(mac ? 'Settings…' : 'Settings', 'goSettings', idle)
  const updates: MenuItem | false = host.updatable && { label: 'Check for Updates…', onSelect: host.checkForUpdates }
  const views: [WorkspaceView, ShortcutId | null][] = [['mail', 'goMail'], ['calendar', 'goCalendar'], ['contacts', 'goContacts'], ['mcp', null], ['activity', null]]
  const menus: (MenuItem | false)[] = [
    mac && {
      label: 'Postroom',
      submenu: [
        { role: 'about' },
        updates,
        separator,
        settings,
        separator,
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'showAll' },
        separator,
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        command('New Message', 'newMessage', idle),
        separator,
        // Not the `close` role: on macOS the first menu with a window role becomes the Window menu.
        { label: 'Close Window', shortcut: 'mod+w', onSelect: host.closeWindow },
        !mac && separator,
        !mac && settings,
        !mac && separator,
        !mac && { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        separator,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...views.map(([view, id]): MenuItem => ({
          label: viewLabels[view],
          shortcut: id ? menuShortcut(id, style) : undefined,
          checked: commands.view() === view,
          disabled: !idle,
          onSelect: () => id ? commands.run(id) : commands.go(view),
        })),
        separator,
        { label: 'Back', shortcut: menuShortcut('back', style), disabled: !commands.history.canGoBack(), onSelect: () => commands.history.back() },
        { label: 'Forward', shortcut: menuShortcut('forward', style), disabled: !commands.history.canGoForward(), onSelect: () => commands.history.forward() },
        separator,
        command('Search…', 'search', idle),
        command(sidebar.shown ? 'Hide Sidebar' : 'Show Sidebar', 'toggleSidebar', sidebar.available),
      ],
    },
    {
      label: 'Message',
      submenu: [
        command('Reply', 'reply', answer),
        command('Reply All', 'replyAll', answer),
        command('Forward', 'forwardMessage', answer),
        separator,
        command('Archive', 'archive', messages),
        command(commands.junkKind() === 'not-junk' ? 'Not Junk' : 'Move to Junk', 'junk', messages),
        command('Move to Trash', 'trash', messages),
        separator,
        command(commands.readKind() === 'read' ? 'Mark as Read' : 'Mark as Unread', 'readState', messages),
        command(commands.flagKind() === 'unflag' ? 'Unflag' : 'Flag', 'flag', messages),
      ],
    },
    // Windows and Linux have no window list, and their window roles act on the app's host for now.
    mac && {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, separator, { role: 'toggleFullScreen' }],
    },
    {
      label: 'Help',
      submenu: [
        command('Keyboard Shortcuts', 'help', idle),
        separator,
        { label: 'Postroom Documentation', onSelect: () => host.openUrl(documentationUrl) },
        { label: 'Report an Issue', onSelect: () => host.openUrl(issuesUrl) },
        !mac && separator,
        !mac && updates,
        !mac && { label: 'About Postroom', disabled: !idle, onSelect: () => commands.navigatePath('/settings/about') },
      ],
    },
  ]
  return menus.filter((menu): menu is MenuItem => menu !== false)
}

/** Sets the application menu while the workspace shows, and puts the platform's default back after. */
export function AppMenu(props: { commands: Commands }) {
  const os = desktopOs()
  if (!os) return null
  const main = currentWindow()
  const host: AppMenuHost = {
    os,
    updatable: updatable(),
    checkForUpdates: () => void checkForUpdates(),
    closeWindow: () => keepInTray() ? main.hide() : main.close(),
    openUrl: url => void openUrl(url),
  }
  effect(() => Menu.setApplicationMenu(appMenu(props.commands, host)))
  cleanup(() => Menu.setApplicationMenu(null))
  return null
}

/**
 * Whether the top bar shows the menus (`AppMenuBar`): on Windows and Linux at the desktop width.
 * Narrower windows keep the menus' shortcuts, and the drawer has the pages.
 */
export const hasMenuBar = () => {
  const os = desktopOs()
  return (os === 'windows' || os === 'linux') && isDesktop()
}

/**
 * The menus as a bar at the start of the top bar on Windows and Linux, whose own menu bar the
 * hidden title bar leaves out; macOS shows them in the system's menu bar.
 */
export function AppMenuBar() {
  return <View class="shrink-0 flex-row items-center">
    <MenuBar testID="app-menu-bar"
      titleClass={lookClass(focusRing + ' h-8 px-2.5 justify-center rounded-control text-small text-foreground-strong hover:bg-hover aria-expanded:bg-active')}
      popupClass={lookClass(popupClass)}
      itemClass={lookClass('flex-row items-center gap-2.5 min-h-8 px-2.5 rounded-[6px] text-small text-foreground-strong focus:bg-hover hover:bg-hover disabled:opacity-50')}
      shortcutClass="text-meta text-muted-foreground"
      checkClass="w-3.5 text-primary"
      separatorClass="h-px my-1 mx-1 bg-border" />
    <View class="w-px h-5 mx-2 bg-border" />
  </View>
}
