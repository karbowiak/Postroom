// Notifications: the reference's NotificationSettings ("This device"), NotificationDevices and
// DesktopStartupSettings. The desktop app registers itself as a `desktop` device, a browser its Web
// Push subscription as a `web` device, and the Android app its ntfy subscription as a `unifiedpush`
// device (state/notifications.ts). The desktop app also has the desktop group: open at login, keep
// running in the tray. Elsewhere (a development host) "This device" shows the reference's
// unsupported state.
import { signal, View } from 'nsh'
import { Application } from 'nsh/desktop'
import { keepInTray, setKeepInTray } from '../../../shell/DesktopApp'
import { desktopChannel } from '../../../state/notifications'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { isStatus } from '../../../api/errors'
import { relativeTime } from '../../../data/format'
import { toMillis } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Switch } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { LoadError, Note, SettingsGroup, SettingsRow, useSettingsAction } from '../kit'

type Device = Schemas['DeviceStatus']
const icons: Record<Device['kind'], keyof typeof si> = { android: 'smartphone', browser: 'globe', desktop: 'monitor' }

/** This device's notifications (a desktop app or a browser): on or off, previews, and whether they come while it is in front. */
function ThisDesktop() {
  const { notifications: n } = useWorkspace()
  void n.checkPermission()
  const on = () => n.choices().enabled && n.permission() === 'granted'
  const blocked = () => n.permission() === 'denied' || n.permission() === 'unavailable'
  const text = {
    desktop: {
      about: 'New unread mail in your Inbox and calendar alerts show as notifications here, and the Dock or taskbar counts unread mail.',
      denied: 'Notifications are turned off for Postroom in your system settings. Turn them on there first.',
      unavailable: 'This build cannot show notifications. Use a Postroom release (the development host shows none on macOS).',
    },
    browser: {
      about: 'New unread mail in your Inbox and calendar alerts show as notifications from this browser, also with Postroom closed.',
      denied: 'Your browser blocks notifications from this site. Allow them in the site settings first.',
      unavailable: 'This browser cannot show notifications from Postroom. Use a current browser at the server’s HTTPS address.',
    },
    android: {
      about: 'New unread mail in your Inbox and calendar alerts show as notifications on this phone, also with Postroom closed. They come through ntfy, which must be installed.',
      denied: 'Notifications are turned off for Postroom in Android’s settings. Turn them on there first.',
      unavailable: 'This phone cannot show notifications from Postroom.',
    },
  }[n.kind]
  const { denied, unavailable } = text
  return <SettingsGroup title="This device" testID="notifications-this-device" description={text.about}>
    <SettingsRow title="Notify me when mail arrives" toggle={() => void n.enable(!on())}
      error={n.permission() === 'denied' ? denied : n.permission() === 'unavailable' ? unavailable : n.error() || undefined}>
      <Switch testID="notify-enabled" label="Notify me when mail arrives" checked={on()} disabled={n.busy() || (blocked() && !on())}
        change={value => void n.enable(value)} />
    </SettingsRow>
    <SettingsRow title="Show the sender and subject" description="Off: the notification only says that new mail arrived."
      toggle={() => void n.choose({ preview: !n.choices().preview })}>
      <Switch testID="notify-preview" label="Show the sender and subject" checked={n.choices().preview}
        change={value => void n.choose({ preview: value })} />
    </SettingsRow>
    <SettingsRow title="Also while Postroom is in front" description="Off: no mail notifications while you have Postroom open in front."
      toggle={() => void n.choose({ alwaysNotify: !n.choices().alwaysNotify })}>
      <Switch testID="notify-always" label="Also while Postroom is in front" checked={n.choices().alwaysNotify}
        change={value => void n.choose({ alwaysNotify: value })} />
    </SettingsRow>
    {n.device() ? <TestRow /> : null}
  </SettingsGroup>
}

/** Sends a test notice through the whole path: the server, this app's live connection and the system's notifications. */
function TestRow() {
  const { notifications: n } = useWorkspace()
  const result = signal<{ message: string; failed: boolean } | null>(null)
  const { busy, act } = useSettingsAction(async () => {}, { onError: message => result.set({ message, failed: true }) })
  const send = () => act('test', async () => {
    result.set(null)
    await n.test()
    result.set({ message: 'Sent. It shows in a moment, even with Postroom in front.', failed: false })
  }, 'The test could not be sent. Try again.')
  return <SettingsRow title="Send a test notification" description="Checks that notifications reach this device."
    error={result()?.failed ? result()!.message : undefined}
    extra={result() && !result()!.failed ? <Text accessibilityLiveRegion="polite" class="text-meta text-muted-foreground">{result()!.message}</Text> : undefined}>
    <Button testID="notify-test" label="Send test" icon={si['bell-ring']} loading={busy() === 'test'} press={() => void send()} />
  </SettingsRow>
}

/** The desktop app's startup and close: open at login (the system's setting) and keep running in the tray. */
function DesktopApp() {
  const atLogin = signal(false)
  void Application.launchAtLogin().then(on => atLogin.set(on), () => {})
  const setAtLogin = async (on: boolean) => {
    atLogin.set(on)
    await Application.setLaunchAtLogin(on).catch(() => {})
    atLogin.set(await Application.launchAtLogin().catch(() => on))
  }
  return <SettingsGroup title="Desktop app" testID="notifications-desktop">
    <SettingsRow title="Open Postroom at login" description="Starts in the tray when you log in to this computer."
      toggle={() => void setAtLogin(!atLogin())}>
      <Switch testID="open-at-login" label="Open Postroom at login" checked={atLogin()} change={value => void setAtLogin(value)} />
    </SettingsRow>
    <SettingsRow title="Keep running in the tray" description="Closing the window keeps Postroom running, so notifications keep coming. Quit from the tray."
      toggle={() => void setKeepInTray(!keepInTray())}>
      <Switch testID="keep-in-tray" label="Keep running in the tray" checked={keepInTray()} change={value => void setKeepInTray(value)} />
    </SettingsRow>
  </SettingsGroup>
}

function ThisDevice() {
  return <SettingsGroup title="This device" padded testID="notifications-this-device">
    <Note>Get notified when unread mail arrives in your Inbox. The desktop app can deliver alerts from the tray.</Note>
    <Alert tone="neutral" title="Push notifications aren’t available here"
      description="This app cannot register for push notifications yet. Turn them on in Postroom in a browser over HTTPS, or in the desktop app." />
    <Note>Mail keeps syncing on the server while you’re away. Background tabs pause routine refreshes and catch up when you return. Existing mail, read-state changes and reindexing don’t trigger alerts.</Note>
  </SettingsGroup>
}

function Devices() {
  const { api, queries, now } = useWorkspace()
  const devices = queries.query(() => ['account', 'notification-devices'], () => api.get('/api/account/notifications/devices'), { staleTime: 0 })
  // A test or a removal reports in the row it came from.
  const result = signal<{ id: string; message: string; failed: boolean } | null>(null)
  const confirming = signal('')
  const { busy, act } = useSettingsAction(() => devices.refetch(), {
    onError: message => { if (result()) result.set({ ...result()!, message, failed: true }) },
  })
  const details = (device: Device) => [
    device.routeLabel,
    device.lastUsedAt ? `last alert ${relativeTime(toMillis(device.lastUsedAt), now())}` : 'no alerts yet',
    `added ${relativeTime(toMillis(device.createdAt), now())}`,
    device.preview && 'previews on',
    device.alwaysNotify && 'alerts while in use',
  ].filter(Boolean).join(' · ')
  const sendTest = (device: Device) => {
    result.set({ id: device.id, message: '', failed: false })
    return act(`test:${device.id}`, async () => {
      await api.post('/api/account/notifications/test', { body: { id: device.id } })
      result.set({ id: device.id, failed: false, message: device.route === 'desktop' ? 'Test queued. Check that the desktop app is running.' : 'Test sent. Check that device.' })
    }, 'The test could not be sent. Try again.')
  }
  const remove = (id: string) => {
    result.set({ id, message: '', failed: false })
    return act(`remove:${id}`, async () => {
      // 404: the device was already removed (from another device); the list refreshes all the same.
      await api.delete('/api/account/notifications', { body: { id } }).catch(error => { if (!isStatus(error, 404)) throw error })
      confirming.set('')
    }, 'The device could not be removed. Try again.')
  }

  return <SettingsGroup title="Devices" description="Every device that gets your mail notifications." testID="notification-devices">
    {devices.error() && !devices.data() ? <View class="py-3"><LoadError error={devices.error()} retry={() => void devices.refetch()} /></View> : null}
    {devices.data() && !devices.data()!.length ? <View class="flex-row items-center gap-2.5 py-3.5 border-t border-border">
      <Icon src={si['bell-off']} size={16} />
      <Text class="flex-1 text-small text-muted-foreground">No device gets notifications yet. Open Postroom on your phone or desktop and enable them.</Text>
    </View> : null}
    {(devices.data() ?? []).map(device => <SettingsRow testID={'device-' + device.id}
      extra={<View class="gap-0.5">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Icon src={si[icons[device.kind]]} size={15} />
          <Text class="text-body font-semibold text-foreground-strong">{device.name}</Text>
          {device.current ? <Badge label="This device" tone="primary" /> : null}
        </View>
        <Text class="text-meta text-muted-foreground leading-[1.5]">{details(device)}</Text>
        {device.error ? <View class="flex-row items-center gap-1">
          <Icon src={si['triangle-alert']} size={13} color={tokenColor('c-yellow')} />
          <Text class="text-meta text-foreground">{'Last delivery failed: ' + device.error}</Text>
        </View> : null}
        {result()?.id === device.id && result()!.message
          ? <Text accessibilityLiveRegion="polite" class={'text-meta ' + (result()!.failed ? 'text-foreground' : 'text-muted-foreground')}>{result()!.message}</Text>
          : null}
      </View>}>
      {confirming() === device.id ? <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-small text-muted-foreground">Remove this device?</Text>
        <Button testID={'device-remove-confirm-' + device.id} label="Remove" size="sm" tone="error" loading={busy() === `remove:${device.id}`} press={() => void remove(device.id)} />
        <Button label="Cancel" size="sm" variant="ghost" tone="neutral" press={() => confirming.set('')} />
      </View> : <View class="flex-row flex-wrap items-center gap-2">
        <Button testID={'device-test-' + device.id} label="Send test" icon={si['bell-ring']} size="sm" variant="outline" tone="primary"
          loading={busy() === `test:${device.id}`} disabled={!!busy() && busy() !== `test:${device.id}`} press={() => void sendTest(device)} />
        {device.current ? null : <Button testID={'device-remove-' + device.id} label="Remove" icon={si['trash-2']} size="sm" variant="ghost" tone="neutral"
          disabled={!!busy()} press={() => confirming.set(device.id)} />}
      </View>}
    </SettingsRow>)}
  </SettingsGroup>
}

export function NotificationsSection() {
  const { notifications } = useWorkspace()
  return <View testID="settings-section-notifications" class="gap-4">
    {notifications.available ? <ThisDesktop /> : <ThisDevice />}
    {desktopChannel() ? <DesktopApp /> : null}
    <Devices />
  </View>
}
