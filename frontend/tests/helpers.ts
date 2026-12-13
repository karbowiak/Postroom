// Steps the test files share: opening an entry at a size and waiting for it, reading the probes'
// "name:value" lines, and finding out what the run can do (headless, held modifier keys).
import { open } from 'nsh/test'

export type App = Awaited<ReturnType<typeof open>>

export interface OpenOptions {
  width?: number
  height?: number
  /** `macos` for right-clicks, Tab focus and held modifier keys headless; `windows` and `linux` for their menu bar; `web` for a browser; `android` for the phone app. */
  platform?: 'macos' | 'windows' | 'linux' | 'web' | 'android'
  /** Stand-ins for native module exports, by module and export (`'postroom-native': { 'Push.opened': null }`). */
  modules?: Record<string, Record<string, unknown>>
  /** A manual clock that only the test moves. */
  clock?: boolean
  storage?: Record<string, string>
  safeArea?: { top?: number; bottom?: number; left?: number; right?: number }
  host?: { params?: Record<string, unknown>; handlers?: Record<string, unknown> }
}

/** Opens `entry` (relative to tests/) at a size, sets the viewport to it and waits for `ready`. */
export async function openAt(entry: string, ready: string, options: OpenOptions = {}) {
  const { width = 1440, height = 900, platform, clock, storage, safeArea, host, modules } = options
  const app = await open(entry, {
    width, height,
    ...(platform ? { platform } : {}),
    ...(modules ? { modules: modules as Record<string, Record<string, {} | null>> } : {}),
    ...(clock ? { clock: {} } : {}),
    ...(storage ? { storage } : {}),
    ...(safeArea ? { safeArea } : {}),
    ...(host ? { host } : {}),
  })
  await app.setViewport(width, height)
  await app.waitFor(ready)
  return app
}

/** The value of a probe's "name:value" line, or undefined. */
export const readout = (app: { texts(): string[] }, name: string) => app.texts().find(t => t.startsWith(name + ':'))?.slice(name.length + 1)

/** The workspace address a probe shows, the first text starting with `prefix`. */
export const pathText = (app: { texts(): string[] }, ...prefixes: string[]) => app.texts().find(t => prefixes.some(prefix => t.startsWith(prefix)))

/** Headless runs draw nothing, so a screenshot rejects there. */
export const headless = (app: App) => app.screenshot().then(() => false, () => true)

/** Modifier keys held over presses run headless only; other targets skip those steps. */
export const holding = (app: App, keys: string) => app.keyboard.down(keys).then(() => true, () => false)

/** Whether the view `selector` finds is selected for assistive tech. */
export const selected = (app: App, selector: string) => app.accessibility(selector)?.selected === true

/** Chooses `item` in the desktop top bar's account menu: a page (`mcp`, `activity`, `settings`), `color-mode`, `card` or `sign-out`. */
export async function fromAccountMenu(app: App, item: 'mcp' | 'activity' | 'settings' | 'color-mode' | 'card' | 'sign-out') {
  await app.press('id:account-menu')
  await app.press(`id:account-menu-item-${item}`)
}
