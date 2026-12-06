import { notificationSubscriptionId, configureNotificationWorker } from '~/utils/notifications'
import { requestErrorMessage } from '~/utils/request-error'
import {
  preferredNativePushRoute,
  useNativeBridge,
  type NativePushTransport,
  type NativeSubscription,
} from './useNativeBridge'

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
  android: boolean
  unifiedPush: boolean
  fcm: boolean
  nativeTransport: NativePushTransport | null
}
export function useNotifications(accountId: string) {
  const native = useNativeBridge()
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
    android: false,
    unifiedPush: false,
    fcm: false,
    nativeTransport: null,
  }))
  async function saveNative(
    device: NativeSubscription,
    preview: boolean,
    alwaysNotify: boolean,
    replaceId?: string,
  ) {
    const saved = await $fetch('/api/settings/notifications', {
      method: 'PUT',
      body: { ...device, preview, alwaysNotify, replaceId },
    })
    const previous = state.value.nativeTransport
    await native.configurePush({ accountId, id: saved.id, transport: device.transport, preview })
    Object.assign(state.value, saved, { nativeTransport: device.transport, error: '' })
    if (previous === 'fcm' && device.transport !== 'fcm') await native.unregisterFcm().catch(() => {})
  }
  async function initializeNative() {
    const local = await native.pushState()
    if (!local) return
    const binding = local.binding?.accountId === accountId ? local.binding : undefined
    if (local.binding && !binding) await native.clearPush()
    const settings = await $fetch('/api/settings/notifications', {
      query: binding ? { id: binding.id } : undefined,
    })
    Object.assign(state.value, settings, {
      id: binding?.id || null,
      android: true,
      supported: true,
      permission: local.permission,
      unifiedPush: local.unifiedPush,
      fcm: local.googleServices && settings.fcmAvailable,
      nativeTransport: settings.enabled ? binding?.transport || null : null,
      error: settings.error || local.error || '',
    })
    if (!binding || !settings.enabled || local.permission !== 'granted') return
    const cached =
      binding.transport === 'unifiedpush' && local.publicKey === settings.publicKey && local.subscription
    const device = cached
      ? { transport: 'unifiedpush' as const, subscription: cached }
      : await native.register(binding.transport, settings.publicKey)
    if (device) await saveNative(device, settings.preview, settings.alwaysNotify, binding.id)
  }
  async function initialize() {
    if (state.value.initializing || state.value.busy) return
    state.value.initializing = true
    if (native.android) {
      state.value.android = true
      state.value.supported = true
      try {
        await initializeNative()
      } catch (error) {
        state.value.error = requestErrorMessage(
          error,
          'Android notification settings could not be loaded.',
          true,
        )
      } finally {
        state.value.ready = true
        state.value.initializing = false
      }
      return
    }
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
  async function enableNative(transport?: NativePushTransport) {
    const local = await native.pushState()
    if (!local) return
    const route = transport || preferredNativePushRoute(local.unifiedPush, state.value.fcm)
    if (!route) {
      throw new Error(
        'Install and open a UnifiedPush distributor such as ntfy, then try again. Firebase Cloud Messaging requires a compatible APK, Google Play services and server setup.',
      )
    }
    const result = await native.requestPushPermission()
    if (result) state.value.permission = result.permission
    if (result?.permission !== 'granted') {
      throw new Error('Allow notifications for Postroom in Android settings, then try again.')
    }
    const device = await native.register(route, state.value.publicKey)
    if (!device) return
    await saveNative(device, state.value.preview, state.value.alwaysNotify, local.binding?.id)
    state.value.notice = 'Notifications enabled on this Android device.'
  }
  async function enable(transport?: NativePushTransport) {
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      if (native.android) {
        await enableNative(transport)
        return
      }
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
      if (native.android) {
        const local = await native.pushState()
        const binding = local?.binding
        if (!binding) throw new Error('Enable notifications on this device first.')
        if (!preview) await native.configurePush({ ...binding, preview })
        const device =
          binding.transport === 'unifiedpush' && local.subscription
            ? { transport: 'unifiedpush' as const, subscription: local.subscription }
            : await native.register(binding.transport, state.value.publicKey)
        if (device) await saveNative(device, preview, alwaysNotify, binding.id)
        state.value.notice = 'Notification preferences saved.'
        return
      }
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
      if (native.android) {
        await native.clearPush().catch(() => {})
      } else {
        const registration = await navigator.serviceWorker.getRegistration('/')
        const subscription = await registration?.pushManager.getSubscription()
        // Revoke locally even if the server is temporarily unreachable.
        if (registration) await configureNotificationWorker(registration, null)
        await subscription?.unsubscribe()
      }
      if (!native.android) state.value.enabled = false
      if (state.value.id) {
        await $fetch('/api/settings/notifications', { method: 'DELETE', body: { id: state.value.id } })
      }
      Object.assign(state.value, {
        enabled: false,
        id: null,
        nativeTransport: null,
        notice: native.android
          ? 'Notifications disabled on this Android device.'
          : 'Notifications disabled for this browser.',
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
      state.value.notice = native.android
        ? 'Test sent to this Android device. Check your notifications.'
        : 'Test sent to this browser. Check your notification centre; Focus mode may silence it.'
    } catch (error) {
      state.value.error = requestErrorMessage(error, 'The test could not be sent. Try again.')
    } finally {
      state.value.busy = false
    }
  }
  return { state, initialize, enable, disable, save, test }
}
