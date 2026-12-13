// A native app keeps its session between launches in the platform's secure store (postroom-native
// `SecureStore`): the Keychain on macOS, the Credential Manager on Windows, the Secret Service on
// Linux, a key in the Android Keystore on Android. Release and development builds alike; the web
// leaves the session to the browser's cookie. Where the store is unavailable (Linux without a
// Secret Service), the session stays in memory and the next launch asks to sign in.
//
// One key per server origin holds the Cookie header the transport tracks (api/http.ts). It is read
// before the first request to that server, written when the header changes, and deleted at sign-out
// and when the server ends the session (state/session.ts `forget`). A read that fails (macOS after an
// update, whose new signature may not read the old item) counts as no session: the user signs in,
// and the save replaces the item.
import { Storage } from 'nsh'
import { SecureStore } from 'postroom-native'
import { originOf } from '../api/http'
import type { SessionCookies } from '../api/http'

/** The store a session is saved in: the platform's secure store, or a test's stand-in. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

type NativeStore = Pick<typeof SecureStore, 'available' | 'get' | 'set' | 'delete'>

/** postroom-native's SecureStore as a KeyValueStore. Where it is unavailable, nothing is read or kept. */
export function secureStore(native: NativeStore = SecureStore): KeyValueStore {
  let usable: Promise<boolean> | undefined
  const available = () => usable ??= native.available().catch(() => false)
  return {
    getItem: async key => await available() ? native.get(key) : null,
    async setItem(key, value) { if (await available()) await native.set(key, value) },
    async removeItem(key) { if (await available()) await native.delete(key) },
  }
}

/**
 * The key of a server's session: its origin. A development build marks its own, since macOS ties an
 * item to the signature of the build that saved it, and a release's signature differs.
 */
export function sessionKey(baseUrl: string, development = false) {
  const origin = originOf(baseUrl) || baseUrl
  return development ? `${origin} (development)` : origin
}

/** Where earlier development builds kept the session, in plain text. */
export const plaintextSessionKey = 'postroom.dev-session'

/** Removes the plain-text copy of a session that an earlier development build kept in nsh Storage. */
export function forgetPlaintextSession() {
  void Storage.removeItem(plaintextSessionKey).catch(() => { /* nothing kept */ })
}

type ScopedCookies = SessionCookies & { scope?(baseUrl: string): void; matches?(baseUrl: string): boolean }

/**
 * `cookies`, restored from `store` before the first request to each server (`restore`) and saved to
 * it whenever the Cookie header changes; an empty header deletes the server's key.
 */
export function persistedCookies(
  cookies: ScopedCookies, store: KeyValueStore, key: (baseUrl: string) => string = sessionKey,
): ScopedCookies & { restore(baseUrl: string): Promise<void> } {
  // The server the cookies belong to, and whether its key may hold a session.
  let base: string | null = null
  let stored = false
  let restoring: { base: string; done: Promise<void> } | null = null
  // One write after another, so a sign-out's delete never overtakes the sign-in's save.
  let writes: Promise<void> = Promise.resolve()
  const save = () => {
    if (base === null) return
    const header = cookies.header()
    if (!header && !stored) return
    const name = key(base)
    stored = Boolean(header)
    writes = writes
      .then(() => header ? store.setItem(name, header) : store.removeItem(name))
      .catch(() => { /* not kept: the next launch signs in again */ })
  }
  return {
    header: () => cookies.header(),
    capture(lines) {
      const before = cookies.header()
      cookies.capture(lines)
      if (cookies.header() !== before) save()
    },
    clear() { cookies.clear(); save() },
    scope(baseUrl) {
      cookies.scope?.(baseUrl)
      if (base !== baseUrl) {
        // Not restored: its key may hold a session.
        base = baseUrl
        stored = true
      }
    },
    matches: baseUrl => cookies.matches?.(baseUrl) ?? true,
    restore(baseUrl) {
      if (restoring?.base === baseUrl) return restoring.done
      const done = writes
        .then(() => store.getItem(key(baseUrl)))
        // Unreadable: a session may be there that this build cannot read. The next save replaces it.
        .then(header => ({ header, readable: true }), () => ({ header: null, readable: false }))
        .then(({ header, readable }) => {
          cookies.scope?.(baseUrl)
          base = baseUrl
          stored = !readable || Boolean(header)
          if (header) cookies.capture(header.split('; '))
        })
      restoring = { base: baseUrl, done }
      return done
    },
  }
}
