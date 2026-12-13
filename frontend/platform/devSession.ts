// Development builds (`nsh run`, `appInfo().development`) keep the native session across restarts
// in nsh Storage, an app-private file that is not encrypted. Release builds keep it in memory only
// until the platform's secure store is available (NOTES.md, API mode follow-ups).
import { Storage } from 'nsh'
import type { SessionCookies } from '../api/http'

export const devSessionKey = 'postroom.dev-session'

type ScopedCookies = SessionCookies & { scope?(baseUrl: string): void; matches?(baseUrl: string): boolean }

interface KeyValueStore {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

/** `cookies`, saved to `store` on every change and restored from it before the first request (`ready`). */
export function persistedCookies(cookies: ScopedCookies, store: KeyValueStore = Storage): ScopedCookies & { ready: Promise<void> } {
  let base: string | null = null
  const save = () => {
    const header = cookies.header()
    const write = header && base !== null ? store.setItem(devSessionKey, JSON.stringify({ base, header })) : store.removeItem(devSessionKey)
    void write.catch(() => { /* not kept: the next launch signs in again */ })
  }
  const ready = store.getItem(devSessionKey).then(saved => {
    const { base: savedBase, header } = saved ? JSON.parse(saved) as { base?: unknown; header?: unknown } : {}
    if (typeof savedBase !== 'string' || typeof header !== 'string' || !header) return
    cookies.scope?.(savedBase)
    base = savedBase
    cookies.capture(header.split('; '))
  }).catch(() => { /* nothing saved, or unreadable: sign in */ })
  return {
    header: () => cookies.header(),
    capture(lines) { cookies.capture(lines); save() },
    clear() { cookies.clear(); save() },
    scope(baseUrl) { cookies.scope?.(baseUrl); base = baseUrl },
    matches: baseUrl => cookies.matches?.(baseUrl) ?? true,
    ready,
  }
}
