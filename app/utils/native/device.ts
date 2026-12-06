import type { pushSettings } from '../../../server/lib/push-subscriptions'

export type PushRoute = 'web' | 'unifiedpush' | 'fcm' | 'desktop'
export type Preferences = { preview: boolean; alwaysNotify: boolean }
export type SavedDevice = Awaited<ReturnType<typeof pushSettings>> & { id: string }
export type DeviceStatus = Partial<Omit<SavedDevice, 'id' | 'error'>> & {
  id: string | null
  supported: boolean
  permission: NotificationPermission
  routes: PushRoute[]
  error?: string | null
}

export type LocalNotification = { title: string; body: string; url?: string; id?: string }
export type DeliverySettings = { id: string | null; preview: boolean }
export type NotificationDevice = {
  read(accountId: string): Promise<DeviceStatus>
  permission(request: boolean): Promise<NotificationPermission>
  register(accountId: string, preferences: Preferences, route?: PushRoute): Promise<SavedDevice>
  save(accountId: string, preferences: Preferences): Promise<SavedDevice>
  clear(accountId: string): Promise<void>
  display(notification: LocalNotification): Promise<void>
  test(id: string): Promise<unknown>
}

export function pushSettingsFor(id?: string | null) {
  return $fetch('/api/settings/notifications', { query: id ? { id } : undefined })
}

export function testPush(id: string) {
  return $fetch('/api/settings/notifications/test', { method: 'POST', body: { id } })
}
