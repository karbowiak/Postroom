import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { PushNotifications } from '@capacitor/push-notifications'

export type NativePushTransport = 'unifiedpush' | 'fcm'
type UnifiedSubscription = { endpoint: string; keys: { p256dh: string; auth: string } }
export type NativeSubscription =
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

export function useNativeBridge() {
  const android = Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('PostroomNative')
  async function register(
    transport: NativePushTransport,
    publicKey: string,
  ): Promise<NativeSubscription | null> {
    if (!android) return null
    if (transport === 'unifiedpush') {
      return { transport, subscription: await PostroomNative.registerUnifiedPush({ publicKey }) }
    }
    return { transport, subscription: { token: await registerFcm() } }
  }
  async function unregisterFcm() {
    if (android && Capacitor.isPluginAvailable('PushNotifications')) await PushNotifications.unregister()
  }
  async function clearPush() {
    if (!android) return
    const state = await PostroomNative.getState()
    await PostroomNative.clearPush()
    if (state.binding?.transport === 'fcm') await unregisterFcm()
  }
  return {
    android,
    lightImpact: () => {
      if (android) void Haptics.impact({ style: ImpactStyle.Light }).catch(() => {})
    },
    pushState: () => (android ? PostroomNative.getState() : Promise.resolve(null)),
    requestPushPermission: () =>
      android ? PostroomNative.requestNotificationPermission() : Promise.resolve(null),
    configurePush: async (binding: NativeBinding & { preview: boolean }) => {
      if (android) await PostroomNative.configurePush(binding)
    },
    register,
    clearPush,
    unregisterFcm,
  }
}
