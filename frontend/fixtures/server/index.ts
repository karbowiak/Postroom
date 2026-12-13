// The fixture backend: every domain's routes over one store, behind the same Transport the HTTP
// client uses. Mode 1 of the frontend (fixture data); api/http.ts is mode 2 (the real backend).
import { activityRoutes } from '../activity'
import { authRoutes, requireSession } from '../auth'
import { calendarRoutes } from '../calendar'
import { contactsRoutes } from '../contacts'
import { mailRoutes } from '../mail'
import { mailCardsRoutes } from '../mailCards'

export { fixtureCardImages } from '../mailCards'
import { mcpRoutes } from '../mcp'
import { settingsRoutes } from '../settings'
import { statusRoutes } from '../status'
import { createFixtureStore } from '../store'
import type { FixtureStore } from '../store'
import { fixtureTransport } from './router'
import type { FixtureServerOptions, Routes } from './router'

export function fixtureRoutes(store: FixtureStore): Routes {
  // Routes outside /api/auth answer 401 while the store is signed out (fixtures/auth.ts).
  return requireSession(store, {
    ...statusRoutes(store),
    ...mailRoutes(store),
    ...mailCardsRoutes(store),
    ...calendarRoutes(store),
    ...contactsRoutes(store),
    ...mcpRoutes(store),
    ...activityRoutes(store),
    ...settingsRoutes(store),
    // Registered after domain routes so GET /api/auth/session reflects the live fixture auth state.
    ...authRoutes(store),
  })
}

export function createFixtureServer(options: FixtureServerOptions & { store?: FixtureStore } = {}) {
  const store = options.store ?? createFixtureStore()
  return { store, transport: fixtureTransport(fixtureRoutes(store), options) }
}
