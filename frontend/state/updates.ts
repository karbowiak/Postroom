// App updates (nsh/updater, nsh.json "updater"): a packaged app checks the GitHub release feed (its
// signed latest.json) when it starts and every six hours, and asks the user in nsh's own prompt:
// the version and its notes, Install Update, Remind Me Later and Skip This Version. The desktop apps
// download and install it themselves (Install and Relaunch, or on quit); Android opens the APK's
// download. The web and development runs find nothing.
import { cleanup, platform } from 'nsh'
import { promptForUpdate } from 'nsh/updater'

const SIX_HOURS = 6 * 60 * 60 * 1000

/** Whether this app updates itself: a native app, not the web one, which the server updates. */
export const updatable = () => platform.os !== 'web'

/** Checks for an update and asks about it. Quiet: nothing shows unless there is one (a check the user did not ask for). */
export function checkForUpdates(quiet = false) {
  if (!updatable()) return Promise.resolve()
  return promptForUpdate({ quiet }).catch(() => {})
}

/** Checks quietly soon after the app starts and every six hours, while the calling component lives. */
export function watchForUpdates() {
  if (!updatable()) return
  const first = setTimeout(() => void checkForUpdates(true), 15_000)
  const every = setInterval(() => void checkForUpdates(true), SIX_HOURS)
  cleanup(() => { clearTimeout(first); clearInterval(every) })
}
