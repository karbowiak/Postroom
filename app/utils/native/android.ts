import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { PushNotifications } from '@capacitor/push-notifications'
import {
  pushSettingsFor,
  testPush,
  type LocalNotification,
  type NotificationDevice,
  type Preferences,
} from './device'

type NativePushTransport = 'unifiedpush' | 'fcm'
type UnifiedSubscription = { endpoint: string; keys: { p256dh: string; auth: string } }
type NativeSubscription =
  | { transport: 'unifiedpush'; subscription: UnifiedSubscription }
  | { transport: 'fcm'; subscription: { token: string } }
type NativeBinding = { accountId: string; id: string; transport: NativePushTransport }
type NativeState = {
  permission: NotificationPermission
  unifiedPush: boolean
  googleServices: boolean
  binding?: NativeBinding
  subscription?: UnifiedSubscription
  publicKey?: string
  error?: string
}
interface PostroomNativePlugin {
  getState(): Promise<NativeState>
  requestNotificationPermission(): Promise<{ permission: NotificationPermission }>
  registerUnifiedPush(options: { publicKey: string }): Promise<UnifiedSubscription>
  configurePush(options: NativeBinding & { preview: boolean }): Promise<void>
  clearPush(): Promise<void>
  showLocal(options: LocalNotification): Promise<void>
  openExternal(options: { url: string }): Promise<void>
  changeServer(): Promise<void>
  setEdgeSwipe(options: { enabled: boolean }): Promise<void>
}

const PostroomNative = registerPlugin<PostroomNativePlugin>('PostroomNative')

export function preferredNativePushRoute(unifiedPush: boolean, fcm: boolean): NativePushTransport | null {
  if (unifiedPush) return 'unifiedpush'
  return fcm ? 'fcm' : null
}

async function registerFcm() {
  const handles: PluginListenerHandle[] = []
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<string>((resolve, reject) => {
      async function register() {
        handles.push(await PushNotifications.addListener('registration', result => resolve(result.value)))
        handles.push(
          await PushNotifications.addListener('registrationError', () => {
            reject(
              new Error(
                'Firebase Cloud Messaging registration failed. Check Google Play services and try again.',
              ),
            )
          }),
        )
        await PushNotifications.register()
      }
      timeout = setTimeout(
        () => reject(new Error('Firebase Cloud Messaging did not respond. Try again.')),
        15000,
      )
      void register().catch(reject)
    })
  } finally {
    clearTimeout(timeout)
    await Promise.allSettled(handles.map(handle => handle.remove()))
  }
}

async function register(transport: NativePushTransport, publicKey: string): Promise<NativeSubscription> {
  if (transport === 'unifiedpush') {
    return { transport, subscription: await PostroomNative.registerUnifiedPush({ publicKey }) }
  }
  return { transport, subscription: { token: await registerFcm() } }
}

async function unregisterFcm() {
  if (Capacitor.isPluginAvailable('PushNotifications')) await PushNotifications.unregister()
}

async function clearPush() {
  const state = await PostroomNative.getState()
  await PostroomNative.clearPush()
  if (state.binding?.transport === 'fcm') await unregisterFcm().catch(() => {})
}

async function saveDevice(
  accountId: string,
  device: NativeSubscription,
  preferences: Preferences,
  binding?: NativeBinding,
) {
  const saved = await $fetch('/api/settings/notifications', {
    method: 'PUT',
    body: {
      ...device,
      preview: preferences.preview,
      alwaysNotify: preferences.alwaysNotify,
      replaceId: binding?.id,
    },
  })
  await PostroomNative.configurePush({
    accountId,
    id: saved.id,
    transport: device.transport,
    preview: preferences.preview,
  })
  if (binding?.transport === 'fcm' && device.transport !== 'fcm') await unregisterFcm().catch(() => {})
  return saved
}

function cachedSubscription(
  local: NativeState,
  binding: NativeBinding,
  publicKey: string,
): NativeSubscription | undefined {
  if (binding.transport === 'unifiedpush' && local.publicKey === publicKey && local.subscription) {
    return { transport: 'unifiedpush', subscription: local.subscription }
  }
}

export const androidNotifications: NotificationDevice = {
  async read(accountId) {
    const local = await PostroomNative.getState()
    const binding = local.binding?.accountId === accountId ? local.binding : undefined
    if (local.binding && !binding) await clearPush()
    let settings = await pushSettingsFor(binding?.id)
    const routes: NativePushTransport[] = []
    if (local.unifiedPush) routes.push('unifiedpush')
    if (local.googleServices && settings.fcmAvailable) routes.push('fcm')
    let id = settings.enabled ? binding?.id || null : null
    if (binding && settings.enabled && local.permission === 'granted') {
      const device =
        cachedSubscription(local, binding, settings.publicKey) ||
        (await register(binding.transport, settings.publicKey))
      const saved = await saveDevice(accountId, device, settings, binding)
      settings = saved
      id = saved.id
    }
    return {
      ...settings,
      id,
      supported: true,
      routes,
      permission: local.permission,
      error: settings.error || local.error || '',
    }
  },
  async permission(request) {
    const local = request
      ? await PostroomNative.requestNotificationPermission()
      : await PostroomNative.getState()
    return local.permission
  },
  async register(accountId, preferences, route) {
    const local = await PostroomNative.getState()
    const settings = await pushSettingsFor()
    const transport =
      route === 'fcm' || route === 'unifiedpush'
        ? route
        : preferredNativePushRoute(local.unifiedPush, local.googleServices && settings.fcmAvailable)
    if (!transport) {
      throw new Error(
        'Install and open a UnifiedPush distributor such as ntfy, then try again. Firebase Cloud Messaging requires Google Play services and server setup.',
      )
    }
    return await saveDevice(
      accountId,
      await register(transport, settings.publicKey),
      preferences,
      local.binding,
    )
  },
  async save(accountId, preferences) {
    const local = await PostroomNative.getState()
    const binding = local.binding?.accountId === accountId ? local.binding : undefined
    if (!binding) throw new Error('Enable notifications on this device first.')
    if (!preferences.preview) await PostroomNative.configurePush({ ...binding, preview: false })
    const publicKey = (await pushSettingsFor()).publicKey
    const device =
      cachedSubscription(local, binding, publicKey) || (await register(binding.transport, publicKey))
    return await saveDevice(accountId, device, preferences, binding)
  },
  clear: clearPush,
  display: alert => PostroomNative.showLocal(alert),
  test: testPush,
}

export const androidShell = {
  changeServer: () => PostroomNative.changeServer(),
  setEdgeSwipe: (enabled: boolean) => PostroomNative.setEdgeSwipe({ enabled }),
  async lightImpact() {
    await Haptics.impact({ style: ImpactStyle.Light })
  },
  async openExternal(url: URL) {
    if (Capacitor.isPluginAvailable('PostroomNative')) {
      await PostroomNative.openExternal({ url: url.href })
    }
  },
}
