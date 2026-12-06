import { notificationSubscriptionId, configureNotificationWorker } from '~/utils/notifications'
import { requestErrorMessage } from '~/utils/request-error'

type NotificationDevice = {
  ready: boolean
  initializing: boolean
  supported: boolean
  permission: NotificationPermission
  id: string | null
  enabled: boolean
  preview: boolean
  alwaysNotify: boolean
  publicKey: string
  busy: boolean
  error: string
  notice: string
  lastDeliveredAt: number | null
}
export function useNotifications(accountId: string) {
  const state = useState<NotificationDevice>(`notifications:${accountId}`, () => ({
    ready: false,
    initializing: false,
    supported: false,
    permission: 'default',
    id: null,
    enabled: false,
    preview: false,
    alwaysNotify: false,
    publicKey: '',
    busy: false,
    error: '',
    notice: '',
    lastDeliveredAt: null,
  }))
  async function initialize() {
    if (state.value.initializing || state.value.busy) return
    state.value.initializing = true
    const supported =
      window.isSecureContext &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window
    state.value.supported = supported
    state.value.permission = 'Notification' in window ? Notification.permission : 'default'
    if (!supported) {
      state.value.ready = true
      state.value.initializing = false
      return
    }
    try {
      const registration = await navigator.serviceWorker.getRegistration('/')
      const subscription = await registration?.pushManager.getSubscription()
      const id = subscription ? await notificationSubscriptionId(subscription.endpoint) : null
      const result = await $fetch('/api/settings/notifications', { query: id ? { id } : undefined })
      if (registration && subscription && result.enabled) {
        // Rebind an already opted-in device to the current login so signing out
        // also revokes it after session renewal, without changing its start time.
        await $fetch('/api/settings/notifications', {
          method: 'PUT',
          body: {
            subscription: subscription.toJSON(),
            preview: result.preview,
            alwaysNotify: result.alwaysNotify,
          },
        })
        await configureNotificationWorker(registration, { accountId, preview: result.preview })
      }
      Object.assign(state.value, result, { id: result.enabled ? id : null, error: result.error || '' })
    } catch (error) {
      state.value.error = requestErrorMessage(error, 'Notification settings could not be loaded.', true)
    } finally {
      state.value.ready = true
      state.value.initializing = false
    }
  }
  async function enable() {
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      // Keep the permission request directly in the user's click gesture (Safari).
      const permission = await Notification.requestPermission()
      state.value.permission = permission
      if (permission !== 'granted') {
        throw new Error(
          permission === 'denied'
            ? 'Notifications are blocked. Allow them in your browser’s site settings, then try again.'
            : 'Notifications were not enabled. Choose Enable notifications when you are ready.',
        )
      }
      const result = await $fetch('/api/settings/notifications')
      const registration = await navigator.serviceWorker.register('/notifications-sw.js', {
        scope: '/',
        updateViaCache: 'none',
      })
      await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      // Recreate subscriptions whose application-server key changed after a restore.
      if (subscription) {
        const key = subscription.options.applicationServerKey
        const encoded = key
          ? btoa(String.fromCharCode(...new Uint8Array(key)))
              .replaceAll('+', '-')
              .replaceAll('/', '_')
              .replaceAll('=', '')
          : ''
        if (encoded !== result.publicKey) {
          await subscription.unsubscribe()
          subscription = null
        }
      }
      const publicKey = Uint8Array.from(
        atob(result.publicKey.replaceAll('-', '+').replaceAll('_', '/')),
        char => char.charCodeAt(0),
      )
      subscription ||= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      })
      const saved = await $fetch('/api/settings/notifications', {
        method: 'PUT',
        body: {
          subscription: subscription.toJSON(),
          preview: state.value.preview,
          alwaysNotify: state.value.alwaysNotify,
        },
      })
      await configureNotificationWorker(registration, { accountId, preview: state.value.preview })
      Object.assign(state.value, saved, { error: '', notice: 'Notifications enabled for this browser.' })
    } catch (error) {
      state.value.error = requestErrorMessage(error, 'Notifications could not be enabled. Try again.', true)
    } finally {
      state.value.busy = false
    }
  }
  async function save(preview: boolean, alwaysNotify: boolean) {
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      const registration = await navigator.serviceWorker.getRegistration('/')
      const subscription = await registration?.pushManager.getSubscription()
      if (!registration || !subscription) throw new Error('Enable notifications in this browser first.')
      // Tightening preview privacy takes effect locally before the network request.
      if (!preview) await configureNotificationWorker(registration, { accountId, preview })
      const saved = await $fetch('/api/settings/notifications', {
        method: 'PUT',
        body: { subscription: subscription.toJSON(), preview, alwaysNotify },
      })
      await configureNotificationWorker(registration, { accountId, preview })
      Object.assign(state.value, saved, { error: '', notice: 'Notification preferences saved.' })
    } catch (error) {
      state.value.error = requestErrorMessage(error, 'Preferences could not be saved. Try again.', true)
    } finally {
      state.value.busy = false
    }
  }
  async function disable() {
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      const registration = await navigator.serviceWorker.getRegistration('/')
      const subscription = await registration?.pushManager.getSubscription()
      // Revoke locally even if the server is temporarily unreachable.
      if (registration) await configureNotificationWorker(registration, null)
      await subscription?.unsubscribe()
      state.value.enabled = false
      if (state.value.id) {
        await $fetch('/api/settings/notifications', { method: 'DELETE', body: { id: state.value.id } })
      }
      Object.assign(state.value, {
        enabled: false,
        id: null,
        notice: 'Notifications disabled for this browser.',
      })
    } catch (error) {
      state.value.error = requestErrorMessage(
        error,
        'Could not finish disabling notifications. Try again.',
        true,
      )
    } finally {
      state.value.busy = false
    }
  }
  async function test() {
    if (!state.value.id) return
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      await $fetch('/api/settings/notifications/test', { method: 'POST', body: { id: state.value.id } })
      state.value.notice =
        'Test sent to this browser. Check your notification centre; Focus mode may silence it.'
    } catch (error) {
      state.value.error = requestErrorMessage(error, 'The test could not be sent. Try again.')
    } finally {
      state.value.busy = false
    }
  }
  return { state, initialize, enable, disable, save, test }
}
