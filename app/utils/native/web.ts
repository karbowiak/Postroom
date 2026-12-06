import { configureNotificationWorker, notificationSubscriptionId } from '../notifications'
import { pushSettingsFor, testPush, type NotificationDevice, type Preferences } from './device'
import { notificationTarget } from './platform'

const supported = () =>
  typeof window !== 'undefined' &&
  window.isSecureContext &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window

async function permission(request: boolean): Promise<NotificationPermission> {
  if (typeof Notification === 'undefined') return 'default'
  return request ? Notification.requestPermission() : Notification.permission
}

async function currentBrowserDevice() {
  const registration = await navigator.serviceWorker.getRegistration('/')
  const subscription = await registration?.pushManager.getSubscription()
  return { registration, subscription }
}

async function saveDevice(
  accountId: string,
  preferences: Preferences,
  registration: ServiceWorkerRegistration,
  subscription: PushSubscription,
) {
  const saved = await $fetch('/api/settings/notifications', {
    method: 'PUT',
    body: {
      subscription: subscription.toJSON(),
      preview: preferences.preview,
      alwaysNotify: preferences.alwaysNotify,
    },
  })
  await configureNotificationWorker(registration, { accountId, preview: preferences.preview })
  return saved
}

function encodeKey(key: ArrayBuffer | null) {
  return key
    ? btoa(String.fromCharCode(...new Uint8Array(key)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')
    : ''
}

export const webNotifications: NotificationDevice = {
  async read(accountId) {
    const status = { supported: supported(), permission: await permission(false), routes: ['web'] as const }
    if (!status.supported) return { ...status, routes: [...status.routes], id: null }
    const { registration, subscription } = await currentBrowserDevice()
    const id = subscription ? await notificationSubscriptionId(subscription.endpoint) : null
    const result = await pushSettingsFor(id)
    // Bind to the current session without resetting the subscription's start time.
    if (registration && subscription && result.enabled) {
      await saveDevice(accountId, result, registration, subscription)
    }
    return { ...status, ...result, routes: [...status.routes], id: result.enabled ? id : null }
  },
  permission,
  async register(accountId, preferences) {
    const result = await pushSettingsFor()
    const registration = await navigator.serviceWorker.register('/notifications-sw.js', {
      scope: '/',
      updateViaCache: 'none',
    })
    await navigator.serviceWorker.ready
    let subscription = await registration.pushManager.getSubscription()
    if (subscription && encodeKey(subscription.options.applicationServerKey) !== result.publicKey) {
      await subscription.unsubscribe()
      subscription = null
    }
    subscription ||= await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.from(
        atob(result.publicKey.replaceAll('-', '+').replaceAll('_', '/')),
        char => char.charCodeAt(0),
      ),
    })
    return await saveDevice(accountId, preferences, registration, subscription)
  },
  async save(accountId, preferences) {
    const { registration, subscription } = await currentBrowserDevice()
    if (!registration || !subscription) throw new Error('Enable notifications in this browser first.')
    if (!preferences.preview) await configureNotificationWorker(registration, { accountId, preview: false })
    return await saveDevice(accountId, preferences, registration, subscription)
  },
  async clear() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const { registration, subscription } = await currentBrowserDevice()
    if (registration) await configureNotificationWorker(registration, null)
    await subscription?.unsubscribe()
  },
  async display(alert) {
    if ((await permission(false)) !== 'granted') return
    const notification = new Notification(alert.title, { body: alert.body, tag: alert.id })
    const target = notificationTarget(alert.url)
    if (target) {
      notification.onclick = () => {
        window.focus()
        window.location.assign(target)
      }
    }
  },
  test: testPush,
}
