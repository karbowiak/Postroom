// New-mail notifications and calendar alerts on this device (the backend's push, src/push/).
//
// - A desktop app registers its installation as a `desktop` device: the server queues each notice
//   for it, /live wakes the app (`desktop-notifications`), and the app claims the notices and shows
//   them with nsh's Notifications. The claim says whether the app is in front, which holds mail's
//   notices back unless the user asked for notifications while using Postroom.
// - A browser registers its Web Push subscription as a `web` device, through the page's host
//   (web/host.js). The server pushes each notice; the service worker it serves shows it, and a
//   press reaches the open app as the host's `push.open` event. /live presence says whether the tab
//   is in front.
//
// Android (UnifiedPush through ntfy) comes later.
import { cleanup, host as pageHost, lifecycle, Notifications, platform, signal, Storage } from 'nsh'
import type { Schemas } from '../api/client'
import type { WorkspaceCore } from './core'

export type Permission = 'default' | 'granted' | 'denied' | 'unavailable'

type Registration = Schemas['NotificationDeviceRegistration']
type BrowserSubscription = Schemas['EncryptedSubscription']

/** What shows notifications: nsh's Notifications in a desktop app, the page's Web Push in a browser, a fake in tests. */
export interface NotificationHost {
  permission(): Promise<Permission>
  requestPermission(): Promise<Permission>
  show(notice: { id: string; title: string; body: string }): Promise<unknown>
  /** A press of a notice: its id, and its path when the press came with one (a browser's). */
  onPress(listener: (id: string, url?: string) => void): () => void
  setBadge(count: number): void
  /** The app is in front. */
  active(): boolean
  /** The device's subscription with a push service, for the server's public key. Without it, the device is a desktop installation. */
  subscribe?(publicKey: string): Promise<Pick<Registration, 'transport' | 'subscription'>>
  /** Drops the subscription when the user turns notifications off. */
  unsubscribe?(): Promise<void>
}

export const systemNotifications: NotificationHost = {
  permission: () => Notifications.permission(),
  requestPermission: () => Notifications.requestPermission(),
  show: notice => Notifications.show(notice),
  onPress: listener => Notifications.on('press', ({ id }) => listener(id)),
  setBadge: count => void Notifications.setBadge(count).catch(() => {}),
  active: () => lifecycle() === 'active',
}

const browserPermission = (request: boolean) =>
  pageHost.call<Permission>('push.permission', { request }).catch(() => 'unavailable' as const)

/** A browser's Web Push, through the page's host: its service worker shows the notices. */
export const browserNotifications: NotificationHost = {
  permission: () => browserPermission(false),
  requestPermission: () => browserPermission(true),
  show: async () => {},
  onPress: listener => pageHost.on('push.open', payload => {
    const { id, url } = payload as { id?: string; url?: string }
    listener(id ?? '', url)
  }),
  setBadge: () => {},
  active: () => lifecycle() === 'active',
  subscribe: async publicKey => ({
    transport: 'web',
    subscription: await pageHost.call<BrowserSubscription>('push.subscribe', { publicKey }),
  }),
  unsubscribe: () => pageHost.call('push.unsubscribe').then(() => {}, () => {}),
}

/** This device's choices, kept on the device: the server's device row ends with the session. */
export interface DeviceChoices {
  enabled: boolean
  /** Show the sender and subject, not only "New mail". */
  preview: boolean
  /** Notify while Postroom is in front too. */
  alwaysNotify: boolean
}

export const choicesKey = 'postroom.notifications'
export const installationKey = 'postroom.installation'
const defaults: DeviceChoices = { enabled: false, preview: true, alwaysNotify: false }

// One press listener per host for the app's life, handing each press to the workspace showing
// notifications now. It starts only once this device shows notifications: a listener the system
// keeps waiting for costs every app without them, and a press that starts the app waits for it.
const listening = new WeakSet<NotificationHost>()
let pressTarget: ((id: string, url?: string) => void) | null = null
function listenForPresses(host: NotificationHost) {
  if (listening.has(host)) return
  listening.add(host)
  host.onPress((id, url) => pressTarget?.(id, url))
}

/** Whether this device is a desktop app (macOS, Windows, Linux), which shows its own notifications. */
export const desktopChannel = () => ['macos', 'windows', 'linux'].includes(platform.os)

/** Whether this device is a browser whose page can subscribe to Web Push (the packaged web app's host). */
export const browserChannel = () => platform.os === 'web' && pageHost.available()

export function createDeviceNotifications(core: WorkspaceCore,
  host: NotificationHost = browserChannel() ? browserNotifications : systemNotifications,
  available = desktopChannel() || browserChannel()) {
  const choices = signal<DeviceChoices>(defaults)
  const permission = signal<Permission>('default')
  /** The registered device's id, the `subscriptionId` /live presence carries. */
  const device = signal<string | null>(null)
  const error = signal('')
  const busy = signal(false)
  /** Where each shown notice leads, by its id, for a press. */
  const urls = new Map<string, string>()

  async function installation() {
    const saved = await Storage.getItem(installationKey).catch(() => null)
    if (saved) return saved
    const id = crypto.randomUUID()
    await Storage.setItem(installationKey, id).catch(() => {})
    return id
  }

  async function save(next: DeviceChoices) {
    choices.set(next)
    await Storage.setItem(choicesKey, JSON.stringify(next)).catch(() => {})
  }

  /** The device's subscription: a browser's with its push service, else this desktop installation. */
  async function subscription(): Promise<Pick<Registration, 'transport' | 'subscription'>> {
    if (!host.subscribe) return { transport: 'desktop', subscription: { installation: await installation() } }
    const { publicKey } = await core.api.get('/api/account/notifications')
    return host.subscribe(publicKey)
  }

  /** Registers this device with the current choices (again after a new sign-in: the row ends with its session). */
  async function register() {
    const saved = await core.api.put('/api/account/notifications', {
      body: { ...await subscription(), preview: choices().preview, alwaysNotify: choices().alwaysNotify } as Registration,
    })
    device.set(saved.id)
    error.set(saved.error ?? '')
  }

  /** Turns this device's notifications on (asking for the permission first) or off. */
  async function enable(on: boolean) {
    if (!available || busy()) return
    busy.set(true)
    error.set('')
    try {
      if (!on) {
        const id = device()
        device.set(null)
        await save({ ...choices(), enabled: false })
        if (id) await core.api.delete('/api/account/notifications', { body: { id } }).catch(() => {})
        await host.unsubscribe?.()
        return
      }
      const granted = await host.requestPermission().catch(() => 'unavailable' as const)
      permission.set(granted)
      if (granted !== 'granted') return
      await save({ ...choices(), enabled: true })
      listen()
      await register()
    } catch (failure) {
      error.set(failure instanceof Error ? failure.message : 'Notifications could not be turned on.')
    } finally {
      busy.set(false)
    }
  }

  /** Changes a choice; a registered device takes it at once. */
  async function choose(change: Partial<Pick<DeviceChoices, 'preview' | 'alwaysNotify'>>) {
    await save({ ...choices(), ...change })
    if (device()) await register().catch(failure => error.set(failure instanceof Error ? failure.message : 'The change was not saved.'))
  }

  /** Asks the server for a test notice: it comes the way mail's notices come (over /live and a claim, or a push). */
  async function test() {
    const id = device()
    if (!id) throw new Error('Turn on notifications on this device first.')
    await core.api.post('/api/account/notifications/test', { body: { id } })
  }

  /** Claims the notices waiting for `id` and shows them (at most a few batches at a time). */
  async function claim(id: string) {
    if (id !== device()) return
    for (let batch = 0; batch < 5; batch++) {
      const claimed: Schemas['ClaimedNotices'] = await core.api.post('/api/account/notifications/desktop', { body: { id, active: host.active() } })
      for (const notice of claimed.notifications) {
        urls.set(notice.id, notice.url)
        await host.show({ id: notice.id, title: notice.title, body: notice.body }).catch(() => {})
      }
      host.setBadge(claimed.unread)
      if (!claimed.hasMore) return
    }
  }

  // A press opens what the notice names (a message, an event) in this workspace's window, while it shows them.
  const open = (id: string, url?: string) => {
    const path = url ?? urls.get(id)
    if (path) core.navigatePath(path)
  }
  const listen = () => {
    listenForPresses(host)
    pressTarget = open
  }
  try { cleanup(() => { if (pressTarget === open) pressTarget = null }) } catch { /* outside a component (a test) */ }

  /** Reads the permission from the system (Settings asks when it opens). */
  async function checkPermission() {
    if (available) permission.set(await host.permission().catch(() => 'unavailable' as const))
  }

  /** Reads this device's choices, and registers again when notifications are on (and still allowed). */
  async function start() {
    if (!available) return
    const saved = await Storage.getItem(choicesKey).catch(() => null)
    if (saved) {
      try { choices.set({ ...defaults, ...JSON.parse(saved) }) } catch { /* the defaults */ }
    }
    if (!choices().enabled) return
    listen()
    await checkPermission()
    if (permission() === 'granted') await register().catch(failure => error.set(failure instanceof Error ? failure.message : ''))
  }
  void start()

  return {
    available, browser: !!host.subscribe, choices, permission, device, error, busy, enable, choose, claim, checkPermission, test,
    setBadge: (count: number) => host.setBadge(count),
  }
}

export type DeviceNotifications = ReturnType<typeof createDeviceNotifications>
