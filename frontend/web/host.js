// The web page's host (nsh.json `web.host`): Web Push for Postroom in a browser. The app calls these
// functions with `host.call`; state/notifications.ts turns them into this device's channel.
//
//   push.permission  { request? } → 'default' | 'granted' | 'denied' | 'unavailable'
//   push.subscribe   { publicKey } → the browser's subscription, as the server registers it
//   push.unsubscribe              → drops the subscription
//
// The server serves the service worker at /push-worker.js (backend/src/web_app/push-worker.js). It
// shows each push, and a press of one reaches the app as the `push.open` event { id, url } when a
// Postroom tab is open; otherwise it opens the app at the url.

const WORKER = '/push-worker.js'

// Headless test runs load this module outside a browser, where none of these exist.
const supported = () =>
  typeof window !== 'undefined' && window.isSecureContext === true && typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

async function permission({ request } = {}) {
  if (!supported()) return 'unavailable'
  if (request && Notification.permission === 'default') return Notification.requestPermission()
  return Notification.permission
}

/** The server's key (unpadded base64url) as the bytes `PushManager` takes. */
function keyBytes(publicKey) {
  const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

const sameKey = (buffer, bytes) => {
  if (!buffer) return false
  const other = new Uint8Array(buffer)
  return other.length === bytes.length && other.every((byte, index) => byte === bytes[index])
}

const unpadded = value => String(value ?? '').replace(/=+$/, '')

async function subscribe({ publicKey }) {
  if (!supported()) throw new Error('This browser cannot show notifications from Postroom.')
  if (typeof publicKey !== 'string' || !publicKey) throw new Error('The server has no push key.')
  await navigator.serviceWorker.register(WORKER, { scope: '/' })
  const registration = await navigator.serviceWorker.ready
  const key = keyBytes(publicKey)
  let subscription = await registration.pushManager.getSubscription()
  // A subscription made for another server key cannot carry this server's pushes.
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe()
    subscription = null
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  const json = subscription.toJSON()
  return {
    endpoint: json.endpoint,
    expirationTime: json.expirationTime ?? null,
    keys: { p256dh: unpadded(json.keys?.p256dh), auth: unpadded(json.keys?.auth) },
  }
}

async function unsubscribe() {
  if (!supported()) return null
  const registration = await navigator.serviceWorker.getRegistration('/')
  const subscription = await registration?.pushManager.getSubscription()
  await subscription?.unsubscribe()
  return null
}

const functions = new Map([
  ['push.permission', permission],
  ['push.subscribe', subscribe],
  ['push.unsubscribe', unsubscribe],
])

export async function createHost(player) {
  if (supported()) {
    navigator.serviceWorker.addEventListener('message', event => {
      const data = event.data
      if (data && data.type === 'postroom.open' && typeof data.url === 'string') {
        player.hostEvent('push.open', { id: data.id ?? '', url: data.url })
      }
    })
  }
  return {
    call(name, args) {
      const handler = functions.get(name)
      if (!handler) throw new Error(`no host function ${name}`)
      return handler(args ?? {})
    },
  }
}
