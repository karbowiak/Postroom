// Settings fixture routes: notifications. A desktop registration is this device in the list (one per
// installation), and its claim hands out the notices tests queue in `desktopNotices`. A browser's
// Web Push registration, and the Android app's UnifiedPush one, is one device per endpoint.
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

export function notificationsRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s } = context
  return {
    'GET /api/account/notifications': () => s().push,
    'PUT /api/account/notifications': ({ body }) => {
      if (body.transport === 'fcm') throw new FixtureError(422, 'The fixture server has no Firebase')
      const hash = (text: string) => [...text].reduce((value, c) => (value * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16)
      const kinds = {
        web: { prefix: 'web-', name: 'Browser', kind: 'browser' as const, label: 'Web Push' },
        unifiedpush: { prefix: 'up-', name: 'Android', kind: 'android' as const, label: 'UnifiedPush' },
        desktop: { prefix: 'desktop-', name: 'Postroom desktop app', kind: 'desktop' as const, label: 'Desktop app' },
      }[body.transport]
      const id = kinds.prefix + (body.transport === 'desktop'
        ? body.subscription.installation.replace(/-/g, '').slice(0, 12)
        : hash(body.subscription.endpoint))
      const device = {
        id, name: kinds.name, kind: kinds.kind,
        route: body.transport, routeLabel: kinds.label, current: true,
        preview: body.preview ?? false, alwaysNotify: body.alwaysNotify ?? false, createdAt: store.now, lastUsedAt: null, error: null,
      }
      s().devices = [...s().devices.filter(d => d.id !== id), device]
      return { ...s().push, id, preview: device.preview, alwaysNotify: device.alwaysNotify, transport: body.transport, enabled: true }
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
