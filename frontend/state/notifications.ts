// New-mail notifications on this device (the backend's push, src/push/). A desktop app registers its
// installation as a `desktop` device: the server queues each notice for it, /live wakes the app
// (`desktop-notifications`), and the app claims the notices and shows them with nsh's
// Notifications. The claim says whether the app is in front, which holds them back unless the user
// asked for notifications while using Postroom. Browsers (Web Push) and Android come later.
import { cleanup, lifecycle, Notifications, platform, signal, Storage } from 'nsh'
import type { Schemas } from '../api/client'
import type { WorkspaceCore } from './core'

export type Permission = 'default' | 'granted' | 'denied' | 'unavailable'

/** What shows notifications: nsh's Notifications in the app, a fake in tests. */
export interface NotificationHost {
  permission(): Promise<Permission>
  requestPermission(): Promise<Permission>
  show(notice: { id: string; title: string; body: string }): Promise<unknown>
  onPress(listener: (id: string) => void): () => void
  setBadge(count: number): void
  /** The app is in front. */
  active(): boolean
}

export const systemNotifications: NotificationHost = {
  permission: () => Notifications.permission(),
  requestPermission: () => Notifications.requestPermission(),
  show: notice => Notifications.show(notice),
  onPress: listener => Notifications.on('press', ({ id }) => listener(id)),
  setBadge: count => void Notifications.setBadge(count).catch(() => {}),
  active: () => lifecycle() === 'active',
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
let pressTarget: ((id: string) => void) | null = null
function listenForPresses(host: NotificationHost) {
  if (listening.has(host)) return
  listening.add(host)
  host.onPress(id => pressTarget?.(id))
}

/** Whether this device has a channel of its own: a desktop app (macOS, Windows, Linux). */
export const desktopChannel = () => ['macos', 'windows', 'linux'].includes(platform.os)

export function createDeviceNotifications(core: WorkspaceCore, host: NotificationHost = systemNotifications, available = desktopChannel()) {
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

  /** Registers this installation with the current choices (again after a new sign-in: the row ends with its session). */
  async function register() {
    const saved = await core.api.put('/api/account/notifications', {
      body: {
        transport: 'desktop', subscription: { installation: await installation() },
        preview: choices().preview, alwaysNotify: choices().alwaysNotify,
      },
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

  /** Asks the server for a test notice: it comes the way mail's notices come, over /live and a claim. */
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

  // A press opens what the notice names (a message) in this workspace's window, while it shows them.
  const open = (id: string) => {
    const url = urls.get(id)
    if (url) core.navigatePath(url)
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
    available, choices, permission, device, error, busy, enable, choose, claim, checkPermission, test,
    setBadge: (count: number) => host.setBadge(count),
  }
}

export type DeviceNotifications = ReturnType<typeof createDeviceNotifications>
