// What every domain's state receives from the workspace: the API client, the query cache, the
// route and navigation, the clock and notifications. Domain modules (state/<domain>.ts) take a
// WorkspaceCore and return their own signals and actions.
import { computed, signal, untracked } from 'nsh'
import type { Accessor } from 'nsh'
import type { Api, Schemas } from '../api/client'
import type { LiveSocket } from '../platform/live'
import { parseWorkspacePath, routePath } from '../data/routes'
import type { WorkspaceRoute, WorkspaceView } from '../data/routes'
import { createQueryClient } from './query'
import { createSharedQueries } from './shared'
import { createToasts } from './toasts'
import { errorMessage } from '../api/errors'

const home: WorkspaceRoute = { view: 'mail', mail: { kind: 'folder', folder: 'INBOX' } }

export interface CoreOptions {
  api: Api
  initialPath?: string
  /** The time relative dates are measured from. Fixtures pin it. */
  now?: () => number
  /**
   * The backend's /live WebSocket URL (mode "api"), or a function read when the socket connects (a
   * native host learns its server at Sign in). Fixture mode has none: its writes invalidate directly.
   */
  liveUrl?: string | (() => string)
  /** Opens the /live socket (default: the global WebSocket). Native hosts and tests pass their own. */
  openLive?: (url: string) => LiveSocket
  /**
   * Where data comes from (api/connect.ts). Fixture-only stand-ins (the sign-out notice, the
   * example MCP endpoint) show only in mode "fixtures"; the default.
   */
  mode?: 'fixtures' | 'api'
  /**
   * Fetches a binary route as a `data:` URL with the session (native hosts in API mode, whose `Image`
   * and `openUrl` carry no session cookie). Absent elsewhere: the web opens the route itself.
   */
  fetchDataUrl?: (path: string) => Promise<string>
  /** The same fetch as bytes with their media type, to save a file (native hosts in API mode). */
  fetchBytes?: (path: string) => Promise<{ type: string; bytes: Uint8Array }>
  /** Signed-in user already resolved by `Root` (avoids a second boot GET /api/auth/session). */
  initialUser?: Schemas['SessionUser'] | null
  /** Offer passkeys, at Sign in and in "Confirm it's you". Default: when the host has WebAuthn (the web). */
  passkeys?: boolean
  /** Session-backed sign-out handler supplied by `Root`. */
  onSignOut?: () => Promise<void>
  /**
   * Forgets the session this device saved (native hosts in API mode, platform/savedSession.ts): at
   * sign-out, and when the server no longer knows it.
   */
  forgetSession?: () => void
}

export function createCore(options: CoreOptions) {
  const route = signal<WorkspaceRoute>(parseWorkspacePath(options.initialPath ?? '/mail/inbox') ?? home)
  const path = computed(() => routePath(route()))
  const view: Accessor<WorkspaceView> = computed(() => route().view)
  /**
   * Where the user has been, for Back and Forward (the mouse's buttons and ⌘[ / ⌘] on the desktops).
   * A browser keeps its own history of the addresses (platform/address.ts); this one is for the
   * native hosts. A new place drops the places ahead, as a browser does.
   */
  const entries = signal<WorkspaceRoute[]>([route()])
  const index = signal(0)
  /** How the route last changed: a browser address replaces its entry for a step back or forward. */
  let lastMove: 'push' | 'step' = 'push'
  function go(next: WorkspaceRoute) {
    if (routePath(next) === routePath(route())) { route.set(next); return }
    lastMove = 'push'
    const kept = entries().slice(0, index() + 1)
    entries.set([...kept, next].slice(-200))
    index.set(entries().length - 1)
    route.set(next)
  }
  const step = (delta: number) => {
    const target = index() + delta
    if (target < 0 || target >= entries().length) return false
    lastMove = 'step'
    index.set(target)
    route.set(entries()[target]!)
    return true
  }
  const queries = createQueryClient({ now: options.now })
  const toasts = createToasts()
  const mode = options.mode ?? 'fixtures'
  const fetchDataUrl = options.fetchDataUrl ? (() => {
    const raw = options.fetchDataUrl
    const cache = new Map<string, Promise<string>>()
    return (path: string) => {
      const hit = cache.get(path)
      if (hit) {
        cache.delete(path)
        cache.set(path, hit)
        return hit
      }
      if (cache.size >= 100) cache.delete(cache.keys().next().value!)
      const pending = raw(path)
      pending.catch(() => { if (cache.get(path) === pending) cache.delete(path) })
      cache.set(path, pending)
      return pending
    }
  })() : undefined
  /** Signs out (POST /api/auth/logout). Fixture data has no session, so it only says so. */
  async function signOut() {
    if (options.onSignOut) {
      try {
        await options.onSignOut()
        return true
      } catch (error) {
        toasts.notify({ title: 'Could not sign out', description: errorMessage(error), tone: 'error' })
        return false
      }
    }
    if (mode !== 'api') {
      toasts.notify({ title: 'Signing out is not available with fixture data', tone: 'neutral' })
      return false
    }
    try {
      await options.api.post('/api/auth/logout')
      toasts.notify({ title: 'Signed out', tone: 'neutral' }, 0)
      return true
    } catch (error) {
      toasts.notify({ title: 'Could not sign out', description: errorMessage(error), tone: 'error' })
      return false
    }
  }
  return {
    api: options.api,
    queries,
    /** Queries more than one view reads, with one key per endpoint (state/shared.ts). */
    shared: createSharedQueries(options.api, queries),
    toasts,
    mode,
    fetchDataUrl,
    fetchBytes: options.fetchBytes,
    initialUser: options.initialUser,
    signOut,
    /** The archive search is open: its start page lists upcoming events, so Calendar's query stays on. */
    spotlightOpen: signal(false),
    now: options.now ?? (() => Date.now()),
    route, path, view,
    navigate(next: WorkspaceRoute) {
      go(next)
    },
    /** Opens a path, as a link or the address bar does. Returns false for a path the shell does not know. */
    navigatePath(next: string) {
      const parsed = parseWorkspacePath(next)
      if (parsed) go(parsed)
      return Boolean(parsed)
    },
    history: {
      back: () => step(-1),
      forward: () => step(1),
      canGoBack: () => index() > 0,
      canGoForward: () => index() < entries().length - 1,
      lastMove: () => lastMove,
    },
  }
}

export type WorkspaceCore = ReturnType<typeof createCore>

/** A request ID for writes the backend deduplicates (mail actions, folder changes): a UUID, as the contract says. */
export function requestId() {
  return crypto.randomUUID()
}
