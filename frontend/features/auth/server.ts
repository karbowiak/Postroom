// The Postroom server a native app signs in to. On the web the app talks to its own origin, and
// fixture data needs no server, so only API mode on a native host asks for one. The address is kept
// with nsh Storage (it is not a secret); the session cookie is not stored here (NOTES.md, API mode
// follow-ups: a native session belongs in the platform's secure store, which nsh does not offer yet).
import { platform, signal, Storage } from 'nsh'

export const serverUrlKey = 'postroom.server'

/** The saved server origin, or '' before the user entered one. Read by the HTTP transport per request. */
export const serverUrl = signal('')

/** Whether the sign-in screen asks for the server: API mode on a native host. */
export function needsServerUrl(mode: 'fixtures' | 'api', os: string = platform.os) {
  return mode === 'api' && os !== 'web'
}

const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/

/**
 * The origin of what the user typed: `postroom.example.test` → `https://postroom.example.test`, and
 * a server on this computer over plain http (`localhost:3210` → `http://localhost:3210`, as
 * `make serve` runs). Plain http is kept only for loopback and `.local`/`.test` hosts
 * (development); null for anything else unusable.
 */
export function normalizeServerUrl(input: string): string | null {
  const text = input.trim()
  if (!text) return null
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  let url: URL
  try { url = new URL(schemed ? text : 'https://' + text) } catch { return null }
  if (!schemed && loopback.test(url.hostname)) url = new URL('http://' + text)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!url.hostname || url.username || url.password) return null
  const local = loopback.test(url.hostname) || /\.(local|test)$/.test(url.hostname)
  if (url.protocol === 'http:' && !local) return null
  return url.origin
}

/** Loads the saved server into `serverUrl`. */
export async function loadServerUrl() {
  try {
    const saved = await Storage.getItem(serverUrlKey)
    const origin = saved ? normalizeServerUrl(saved) : null
    if (origin) serverUrl.set(origin)
  } catch { /* no storage: the user enters it again */ }
  return serverUrl()
}

/** Saves a server the user entered; returns its origin, or null when it is not a usable address. */
export async function saveServerUrl(input: string) {
  const origin = normalizeServerUrl(input)
  if (!origin) return null
  serverUrl.set(origin)
  try { await Storage.setItem(serverUrlKey, origin) } catch { /* kept for this run only */ }
  return origin
}
