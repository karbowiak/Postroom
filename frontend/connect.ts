// Picks where data comes from. Mode "fixtures" answers every request from the in-memory fixture
// backend (fixtures/); mode "api" sends them to a running Postroom backend (api/http.ts). The UI
// gets the same typed client either way, so both modes run the same request, cache and refresh code.
//
// The fixture backend loads with `import()` on the first fixture request: a split build
// (`nsh build --split`) keeps it, and its seed data, in a chunk an API build never loads.
import { appInfo, platform, UrlScheme } from 'nsh'
import type { ApiRequest, Transport } from './api/client'
import { createApi } from './api/client'
import type { HttpOptions, SessionCookies } from './api/http'
import { httpBytes, httpDataUrl, httpTransport, memoryCookies, noSessionCookie, originOf } from './api/http'
import { setCardImageSource } from './data/mailHighlight'
import { serverUrl } from './features/auth/server'
import { fixtureNow } from './fixtures/clock'
import type { FixtureStore } from './fixtures/store'
import { forgetPlaintextSession, persistedCookies, secureStore, sessionKey } from './platform/savedSession'
import { browserSocket, nativeSocket } from './platform/live'
import type { CoreOptions } from './state/core'

export type DataMode =
  | {
    mode: 'fixtures'
    store?: FixtureStore
    /** Milliseconds each fixture response waits, to show loading states (and catch read-once bugs in tests). */
    latency?: number
    /** Called for every fixture request: tests count them. */
    onRequest?: (request: ApiRequest) => void
  }
  // The workspace API authenticates with the session cookie.
  | {
    mode: 'api'
    /** Read on every request and when /live connects: a getter follows the server entered at sign-in. */
    baseUrl: string
    timeout?: number
    /**
     * Native transport (default: off the web): the session cookie lives in memory and in the
     * platform's secure store, goes out as an explicit Cookie header with `Origin` on writes, and
     * /live opens through nsh's `websocket` module.
     */
    native?: boolean
  }

/**
 * API mode against the real backend: the page's own origin on the web (the same-origin proxy,
 * scripts/live-proxy.ts), the server entered at Sign in on a native host (features/auth/server.ts).
 */
export function serverConnection(initialPath?: string): DataMode & { initialPath?: string } {
  return { mode: 'api', get baseUrl() { return platform.os === 'web' ? '' : serverUrl() }, initialPath }
}

/** The transport's options, keeping `baseUrl` a getter so each request reads it anew (no spread). */
function transportOptions(options: Extract<DataMode, { mode: 'api' }>, cookies?: SessionCookies): HttpOptions {
  return {
    get baseUrl() { return options.baseUrl },
    timeout: options.timeout, cookies,
  }
}

export function connect(options: DataMode & { initialPath?: string }): CoreOptions {
  if (options.mode === 'api') {
    const native = options.native ?? platform.os !== 'web'
    // The session survives a restart in the platform's secure store (platform/savedSession.ts).
    const development = native && appInfo().development
    const cookies = native ? persistedCookies(memoryCookies(), secureStore(), base => sessionKey(base, development)) : undefined
    if (native) forgetPlaintextSession()
    // Card thumbnails come from the backend's image route: on the web as a URL, on a native host as
    // bytes fetched with the session cookie, which its `Image` would not send (kept per image).
    const dataUrl = native ? httpDataUrl(transportOptions(options, cookies)) : undefined
    setCardImageSource(null)
    // Worked out when /live connects, not now: a native host learns its server at Sign in.
    // Same-origin on the web: the page's own origin, from its address.
    const origin = () => originOf(options.baseUrl) || (UrlScheme.url()?.match(/^https?:\/\/[^/]+/)?.[0] ?? '')
    return {
      api: createApi(httpTransport(transportOptions(options, cookies))), initialPath: options.initialPath, mode: 'api', fetchDataUrl: dataUrl,
      fetchBytes: native ? httpBytes(transportOptions(options, cookies)) : undefined,
      liveUrl: () => { const base = origin(); return base ? base.replace(/^http/, 'ws') + '/live' : '' },
      // The global WebSocket of a native host sends no session cookie; nsh's websocket module takes
      // the in-memory one and the exact Origin the backend checks.
      openLive: cookies ? url => nativeSocket(url, { cookie: cookies.header() || noSessionCookie, origin: origin() }) : browserSocket,
      forgetSession: cookies ? () => cookies.clear() : undefined,
    }
  }
  const { store, latency, onRequest } = options
  let server: Promise<Transport> | undefined
  const load = () => server ??= import('./fixtures/server').then(fixtures => {
    // The fixture backend has no image bytes: thumbnails are bundled pictures.
    setCardImageSource(fixtures.fixtureCardImages)
    return fixtures.createFixtureServer({ store, latency, onRequest }).transport
  })
  const transport: Transport = async request => (await load())(request)
  const fetchDataUrl = async (path: string) => {
    const match = /^\/api\/contacts\/(\d+)\/photo(?:\?|$)/.exec(path)
    if (!match) throw new Error(`No fixture data URL for ${path}`)
    const response = await transport({ method: 'get', path: '/api/contacts/{id}/photo', params: { id: Number(match[1]) }, query: {} })
    if (response.status === 200 && typeof response.body === 'string') return response.body
    throw new Error(`Could not load fixture image (${response.status})`)
  }
  // Start loading at once, so the first requests do not wait for it.
  void load()
  return { api: createApi(transport), now: () => store?.now ?? fixtureNow, initialPath: options.initialPath, mode: 'fixtures', fetchDataUrl }
}
