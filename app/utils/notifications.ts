import { useNativeBridge } from '../composables/useNativeBridge'
export async function notificationSubscriptionId(endpoint: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}
export function configureNotificationWorker(
  registration: ServiceWorkerRegistration,
  config: {
    accountId: string
    preview: boolean
  } | null,
) {
  const worker = registration.active
  if (!worker) return Promise.reject(new Error('Notification service is still starting. Try again.'))
  return new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel()
    const timeout = setTimeout(() => {
      channel.port1.close()
      reject(new Error('Notification service did not respond. Reload and try again.'))
    }, 5000)
    channel.port1.onmessage = event => {
      clearTimeout(timeout)
      channel.port1.close()
      if (event.data?.ok) resolve()
      else reject(new Error('Notification settings could not be saved in this browser.'))
    }
    worker.postMessage({ type: 'configure', config }, [channel.port2])
  })
}
export async function clearNotificationDevice() {
  const native = useNativeBridge()
  if (native.android) return await native.clearPush()
  if (!('serviceWorker' in navigator)) return
  const registration = await navigator.serviceWorker.getRegistration('/')
  if (!registration) return
  await configureNotificationWorker(registration, null)
  const subscription = await registration.pushManager.getSubscription()
  await subscription?.unsubscribe()
}
