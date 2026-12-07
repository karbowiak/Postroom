import {
  pushSettingsFor,
  testPush,
  type DeliverySettings,
  type LocalNotification,
  type NotificationDevice,
  type Preferences,
} from './device'
import { notificationTarget } from './platform'

export type ResizeEdge =
  'North' | 'NorthEast' | 'East' | 'SouthEast' | 'South' | 'SouthWest' | 'West' | 'NorthWest'

type DesktopWindow = Window & {
  __TAURI_INTERNALS__?: { invoke<T>(command: string, args: Record<string, unknown>): Promise<T> }
}

function invoke<T>(command: string, args: Record<string, unknown>) {
  const bridge = (window as DesktopWindow).__TAURI_INTERNALS__
  if (!bridge) return Promise.reject(new Error('The desktop bridge is unavailable.'))
  return bridge.invoke<T>(command, args).catch((error: unknown) => {
    throw new Error(typeof error === 'string' ? error : 'The desktop app could not complete this request.')
  })
}

const bindingKey = (accountId: string) => `postroom.desktop-notifications.${accountId}`
function installationId() {
  const key = 'postroom.desktop-installation'
  const saved = localStorage.getItem(key)
  if (saved) return saved
  // getRandomValues is also available on explicitly allowed HTTP origins.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  const fresh = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
    '-',
  )
  localStorage.setItem(key, fresh)
  return fresh
}

async function saveDevice(accountId: string, preferences: Preferences) {
  const result = await $fetch('/api/settings/notifications', {
    method: 'PUT',
    body: {
      transport: 'desktop',
      subscription: { installation: installationId() },
      preview: preferences.preview,
      alwaysNotify: preferences.alwaysNotify,
    },
  })
  localStorage.setItem(bindingKey(accountId), result.id)
  return result
}

async function permission(request: boolean): Promise<NotificationPermission> {
  return invoke<NotificationPermission>('desktop_permission', { request })
}

async function display(alert: LocalNotification) {
  const target = notificationTarget(alert.url)
  await invoke<null>('show_notification', {
    title: alert.title,
    body: alert.body,
    path: target && target.pathname + target.search,
  })
}

export const desktopNotifications: NotificationDevice = {
  async read(accountId) {
    const id = localStorage.getItem(bindingKey(accountId))
    const [result, granted] = await Promise.all([pushSettingsFor(id), permission(false)])
    const status = result.enabled ? await saveDevice(accountId, result) : { ...result, id: null }
    return { ...status, supported: true, routes: ['desktop'], permission: granted }
  },
  permission,
  register: saveDevice,
  save: saveDevice,
  async clear(accountId) {
    localStorage.removeItem(bindingKey(accountId))
  },
  display,
  test: testPush,
}

export function listenForDesktopNotifications(settings: () => DeliverySettings) {
  const controller = new AbortController()
  let busy = false
  let pending = false
  async function pull() {
    const { id } = settings()
    if (!id || controller.signal.aborted) return
    if (busy) {
      pending = true
      return
    }
    busy = true
    try {
      if ((await permission(false)) !== 'granted' || controller.signal.aborted) return
      const { notifications, unread, hasMore } = await $fetch('/api/settings/notifications/desktop', {
        method: 'POST',
        body: { id, active: document.visibilityState === 'visible' && document.hasFocus() },
        signal: controller.signal,
        retry: 0,
      })
      if (controller.signal.aborted || settings().id !== id) return
      pending ||= !!hasMore
      await desktopShell.setUnreadCount(unread).catch(() => {})
      for (const notification of notifications) {
        const current = settings()
        if (controller.signal.aborted || current.id !== id) return
        if (notification.expiresAt <= Date.now()) continue
        const alert =
          notification.test || current.preview
            ? notification
            : { ...notification, title: 'Postroom', body: 'New mail in your Inbox.' }
        await display(alert).catch(() => {})
      }
    } finally {
      busy = false
      if (pending) {
        pending = false
        check()
      }
    }
  }
  const check = () => void pull().catch(() => {})
  const tick = 'postroom:desktop-notification-tick'
  window.addEventListener(tick, check)
  check()
  return {
    check,
    stop() {
      window.removeEventListener(tick, check)
      controller.abort()
    },
  }
}

// The core window commands act on the calling window when no label is given.
export const desktopWindow = {
  minimize: () => invoke<null>('plugin:window|minimize', {}),
  toggleMaximize: () => invoke<null>('plugin:window|toggle_maximize', {}),
  close: () => invoke<null>('plugin:window|close', {}),
  isMaximized: () => invoke<boolean>('plugin:window|is_maximized', {}),
  isFullscreen: () => invoke<boolean>('plugin:window|is_fullscreen', {}),
  startResizing: (edge: ResizeEdge) => invoke<null>('plugin:window|start_resize_dragging', { value: edge }),
}

export const desktopShell = {
  openExternal: (url: URL) => invoke<null>('open_external', { url: url.href }),
  setUnreadCount: (count: number) => invoke<null>('set_unread_count', { count }),
  listenForNotifications: listenForDesktopNotifications,
  /** Whether Postroom starts in the background at login. Desktop apps released before this command reject it. */
  startAtLogin: () => invoke<boolean>('start_at_login', {}),
  setStartAtLogin: (enabled: boolean) => invoke<boolean>('set_start_at_login', { enabled }),
}
