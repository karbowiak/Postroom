import { cleanup, effect, platform, UrlScheme } from 'nsh'
import type { Workspace } from '../state/workspace'

const pathOf = (url: string) => {
  try { return new URL(url).pathname } catch { return null }
}

/**
 * Keeps the browser address and history in step with the workspace route on the web, as the
 * reference's router does. Native hosts have no address bar, so this does nothing there.
 */
export function syncAddress(workspace: Workspace) {
  if (platform.os !== 'web') return
  const initial = pathOf(UrlScheme.url() ?? '')
  if (initial && initial !== '/') workspace.navigatePath(initial)
  let shown = pathOf(UrlScheme.url() ?? '')
  effect(() => {
    const path = workspace.path()
    if (path === shown) return
    // A step through the app's own history (Escape from an expanded event) replaces the address,
    // so the browser's Back does not return to the place just left.
    UrlScheme.setUrl(path, { history: shown && workspace.history.lastMove() === 'push' ? 'push' : 'replace' })
    shown = path
  })
  cleanup(UrlScheme.on('change', change => {
    const path = pathOf(change.url)
    if (path && workspace.navigatePath(path)) shown = path
  }))
}
