import { useNative } from './useNative'
import type { DeviceStatus, PushRoute } from '../utils/native/device'
import { requestErrorMessage } from '../utils/request-error'

const routeNames: Record<PushRoute, string> = {
  web: 'Web Push',
  unifiedpush: 'UnifiedPush',
  fcm: 'Firebase Cloud Messaging',
  desktop: 'Postroom desktop',
}
const deviceNames = { web: 'this browser', android: 'this Android device', desktop: 'this desktop app' }
const deniedMessages = {
  web: 'Blocked in your browser’s site settings. Allow notifications there to enable them.',
  android: 'Allow notifications for Postroom in Android settings.',
  desktop: 'Allow notifications for Postroom in your system settings.',
}

/** Turning notifications off on a device is remembered there, so the apps do not sign it up again. */
const optOutKey = (accountId: string) => `postroom.notifications-off.${accountId}`
function optedOut(accountId: string) {
  try {
    return localStorage.getItem(optOutKey(accountId)) === '1'
  } catch {
    return false
  }
}
function rememberOptOut(accountId: string, off: boolean) {
  try {
    if (off) localStorage.setItem(optOutKey(accountId), '1')
    else localStorage.removeItem(optOutKey(accountId))
  } catch {
    // Storage can be unavailable; the choice then lasts until the app restarts.
  }
}

type NotificationsState = DeviceStatus & {
  ready: boolean
  busy: boolean
  enabled: boolean
  preview: boolean
  alwaysNotify: boolean
  error: string
  notice: string
}

export function useNotifications(accountId: string) {
  const native = useNative()
  const state = useState<NotificationsState>(`notifications:${accountId}`, () => ({
    ready: false,
    supported: false,
    busy: false,
    enabled: false,
    id: null,
    permission: 'default',
    routes: [],
    preview: false,
    alwaysNotify: false,
    error: '',
    notice: '',
  }))
  const device = deviceNames[native.platform]
  const denied = deniedMessages[native.platform]
  const description = computed(() =>
    state.value.permission === 'denied'
      ? denied
      : `Applies to ${device}. Signing out disables its notifications.`,
  )
  const routeDescription = computed(() => {
    if (!state.value.ready) return 'Checking this device…'
    const route = state.value.transport || state.value.routes[0]
    if (route) return routeNames[route]
    return native.platform === 'android'
      ? 'Install and open a UnifiedPush distributor such as ntfy to enable notifications.'
      : routeNames[native.platform]
  })
  const alternateRoute = computed(() =>
    state.value.transport ? state.value.routes.find(route => route !== state.value.transport) : undefined,
  )

  async function action(work: () => Promise<void>, fallback: string) {
    if (state.value.busy) return
    state.value.busy = true
    state.value.error = ''
    state.value.notice = ''
    try {
      await work()
    } catch (error) {
      state.value.error = requestErrorMessage(error, fallback, true)
    } finally {
      state.value.busy = false
    }
  }

  async function initialize() {
    if (state.value.busy) return
    await action(async () => {
      Object.assign(state.value, await native.readPush(accountId))
      state.value.error ||= ''
    }, 'Notification settings could not be loaded.')
    state.value.ready = true
  }

  async function enable(route?: PushRoute) {
    await action(async () => {
      const permission = await native.notificationPermission(true)
      state.value.permission = permission
      if (permission !== 'granted') {
        throw new Error(
          permission === 'denied' ? denied : 'Notifications were not enabled. Try again when you are ready.',
        )
      }
      const result = await native.registerPush(accountId, state.value, route)
      rememberOptOut(accountId, false)
      Object.assign(state.value, result, { error: '', notice: `Notifications enabled for ${device}.` })
    }, 'Notifications could not be enabled. Try again.')
  }

  async function save(preview: boolean, alwaysNotify: boolean) {
    await action(async () => {
      if (!preview) state.value.preview = false
      const result = await native.savePush(accountId, { preview, alwaysNotify })
      Object.assign(state.value, result, { error: '', notice: 'Notification preferences saved.' })
    }, 'Preferences could not be saved. Try again.')
  }

  async function disable() {
    await action(async () => {
      await native.clearPush(accountId)
      state.value.enabled = false
      if (state.value.id) {
        await $fetch('/api/settings/notifications', { method: 'DELETE', body: { id: state.value.id } })
      }
      rememberOptOut(accountId, true)
      Object.assign(state.value, {
        enabled: false,
        id: null,
        transport: null,
        notice: `Notifications disabled for ${device}.`,
      })
    }, 'Could not finish disabling notifications. Try again.')
  }

  /**
   * The Android and desktop apps sign their device up on their own: the first time they open, and
   * again when the server lost the registration. A device where notifications were turned off, or
   * where the system blocks them, is left alone. Browsers wait for the person to turn them on.
   */
  async function autoRegister() {
    if (native.platform === 'web' || !accountId || optedOut(accountId)) return
    await initialize()
    const current = state.value
    if (!current.supported || current.enabled || current.permission === 'denied' || !current.routes.length) {
      return
    }
    await enable()
  }

  async function test() {
    const id = state.value.id
    if (!id) return
    await action(async () => {
      await native.testPush(id)
      state.value.notice =
        native.platform === 'desktop'
          ? 'Test queued. Check your system notifications.'
          : `Test sent to ${device}. Check your notifications.`
    }, 'The test could not be sent. Try again.')
  }

  return {
    state,
    description,
    routeDescription,
    alternateRoute,
    routeNames,
    initialize,
    autoRegister,
    enable,
    disable,
    save,
    test,
  }
}
