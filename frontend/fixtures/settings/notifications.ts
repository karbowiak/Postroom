// Settings fixture routes: notifications.
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

export function notificationsRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s } = context
  return {
    'GET /api/account/notifications': () => s().push,
    'GET /api/account/notifications/devices': () => s().devices,
    'DELETE /api/account/notifications': ({ body }) => {
      if (!s().devices.some(d => d.id === body.id)) throw new FixtureError(404, 'Device not found')
      s().devices = s().devices.filter(d => d.id !== body.id)
      return { ok: true }
    },
    'POST /api/account/notifications/test': ({ body }) => {
      const device = s().devices.find(d => d.id === body.id)
      if (!device) throw new FixtureError(404, 'Device not found')
      device.lastUsedAt = Math.floor(store.now / 1000)
      return { ok: true }
    },
  }
}
