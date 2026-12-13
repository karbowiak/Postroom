// Settings fixture routes: notifications. A desktop registration is this device in the list (one per
// installation), and its claim hands out the notices tests queue in `desktopNotices`.
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

export function notificationsRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s } = context
  return {
    'GET /api/account/notifications': () => s().push,
    'PUT /api/account/notifications': ({ body }) => {
      if (body.transport !== 'desktop') throw new FixtureError(422, 'The fixture server registers desktop apps only')
      const id = 'desktop-' + body.subscription.installation.replace(/-/g, '').slice(0, 12)
      const device = {
        id, name: 'Postroom desktop app', kind: 'desktop' as const, route: 'desktop' as const, routeLabel: 'Desktop app', current: true,
        preview: body.preview ?? false, alwaysNotify: body.alwaysNotify ?? false, createdAt: store.now, lastUsedAt: null, error: null,
      }
      s().devices = [...s().devices.filter(d => d.id !== id), device]
      return { ...s().push, id, preview: device.preview, alwaysNotify: device.alwaysNotify, transport: 'desktop' as const, enabled: true }
    },
    'GET /api/account/notifications/devices': () => s().devices,
    'DELETE /api/account/notifications': ({ body }) => {
      if (!s().devices.some(d => d.id === body.id)) throw new FixtureError(404, 'Device not found')
      s().devices = s().devices.filter(d => d.id !== body.id)
      delete s().desktopNotices[body.id]
      return { ok: true }
    },
    'POST /api/account/notifications/desktop': ({ body }) => {
      const device = s().devices.find(d => d.id === body.id && d.route === 'desktop')
      if (!device) throw new FixtureError(404, 'Device not found')
      const waiting = s().desktopNotices[body.id] ?? []
      delete s().desktopNotices[body.id]
      // In front, a device that does not always notify gets none: as the backend's claim.
      const notifications = body.active && !device.alwaysNotify ? [] : waiting
      if (notifications.length) device.lastUsedAt = store.now
      const unread = store.mail.messages.filter(m => m.placements.some(p => p.folder === 'INBOX' && !p.seen)).length
      return { notifications, unread }
    },
    'POST /api/account/notifications/test': ({ body }) => {
      const device = s().devices.find(d => d.id === body.id)
      if (!device) throw new FixtureError(404, 'Device not found')
      device.lastUsedAt = Math.floor(store.now / 1000)
      return { ok: true }
    },
  }
}
