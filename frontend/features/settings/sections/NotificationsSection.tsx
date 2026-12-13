// Notifications: the reference's NotificationSettings ("This device"), NotificationDevices and
// DesktopStartupSettings. This app cannot register a push subscription (the contract's
// PUT /api/account/notifications needs a Web Push, UnifiedPush, FCM or desktop subscription), so
// "This device" shows the reference's unsupported state. The desktop login item needs a desktop
// host API, so that group stays hidden, as the reference hides it when the app cannot answer.
import { signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { isStatus } from '../../../api/errors'
import { relativeTime } from '../../../data/format'
import { toMillis } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { LoadError, Note, SettingsGroup, SettingsRow, useSettingsAction } from '../kit'

type Device = Schemas['DeviceStatus']
const icons: Record<Device['kind'], keyof typeof si> = { android: 'smartphone', browser: 'globe', desktop: 'monitor' }

function ThisDevice() {
  return <SettingsGroup title="This device" padded testID="notifications-this-device">
    <Note>Get notified when unread mail arrives in your Inbox. The desktop app can deliver alerts from the tray.</Note>
    <Alert tone="neutral" title="Push notifications aren’t available here"
      description="This app cannot register for push notifications yet. Enable them in Postroom in a browser over HTTPS, on your phone, or in the desktop app." />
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
        <Button testID={'device-test-' + device.id} label="Send test" icon={si['bell-ring']} size="sm" variant="ghost" tone="neutral"
          loading={busy() === `test:${device.id}`} disabled={!!busy() && busy() !== `test:${device.id}`} press={() => void sendTest(device)} />
        {device.current ? null : <Button testID={'device-remove-' + device.id} label="Remove" icon={si['trash-2']} size="sm" variant="ghost" tone="neutral"
          disabled={!!busy()} press={() => confirming.set(device.id)} />}
      </View>}
    </SettingsRow>)}
  </SettingsGroup>
}

export function NotificationsSection() {
  return <View testID="settings-section-notifications" class="gap-4">
    <ThisDevice />
    <Devices />
  </View>
}
