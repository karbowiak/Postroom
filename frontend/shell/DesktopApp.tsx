// The desktop app around its window (macOS, Windows, Linux): a tray icon showing the unread count,
// which opens the window; closing the window keeps the app running in the tray, so notifications
// keep coming (a choice on this device turns it off); the Dock or taskbar badge counts unread Inbox
// mail. Opening at login is the system's setting, which Settings → Notifications changes.
import { cleanup, effect, platform, signal, Storage } from 'nsh'
import { Application, currentWindow, Tray } from 'nsh/desktop'
import trayIcon from '../assets/icon/tray.svg'
import { useMailboxSections } from '../features/mail/MailboxSidebar'
import { useComposer } from '../state/composer'
import { desktopChannel } from '../state/notifications'
import { useWorkspace } from '../state/workspace'

export const trayKey = 'postroom.tray'

/** Keep running in the tray when the window closes (on by default). */
export const keepInTray = signal(true)
void Storage.getItem(trayKey).then(saved => { if (saved === 'false') keepInTray.set(false) }, () => {})

export async function setKeepInTray(on: boolean) {
  keepInTray.set(on)
  await Storage.setItem(trayKey, String(on)).catch(() => {})
}

export function DesktopApp() {
  if (!desktopChannel()) return null
  const { notifications } = useWorkspace()
  const composer = useComposer()
  const sections = useMailboxSections()
  const unread = () => sections()[0]?.items.find(item => item.key === 'inbox')?.count ?? 0
  const main = currentWindow()
  const open = () => main.focus()

  // Closing the window hides it while the tray keeps the app; otherwise the platform decides.
  effect(() => {
    main.set({ closeOnPress: !keepInTray() })
    Application.setQuitMode(keepInTray() ? 'explicit' : 'platform')
  })
  main.on('closePress', () => { if (keepInTray()) main.hide() })
  // macOS: a click on the Dock icon shows the hidden window.
  cleanup(Application.on('reopen', open))
  cleanup(() => Tray.set(null))

  effect(() => {
    if (!keepInTray()) { Tray.set(null); return }
    const count = unread()
    Tray.set({
      icon: trayIcon,
      tooltip: count ? `Postroom: ${count} unread` : 'Postroom',
      title: platform.os === 'macos' && count ? [{ text: String(count) }] : undefined,
      onClick: open,
      menu: [
        { label: 'Open Postroom', onSelect: open },
        { label: 'New mail', onSelect: () => { open(); composer.open('new') } },
        { type: 'separator' },
        { label: 'Quit Postroom', onSelect: () => Application.quit() },
      ],
    })
  })
  effect(() => notifications.setBadge(unread()))
  return null
}
