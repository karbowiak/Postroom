// Postroom's service worker, served at /push-worker.js beside the web app. It shows the server's Web
// Push notices (src/push/: {id, title, body, url, expiresAt}) and, when the user presses one, opens
// the app at the notice's path: in an open Postroom tab, else in a new one. It caches nothing.
'use strict'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

/** A path of this origin, or the app's root: a notice never opens another site. */
function appPath(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? url : '/'
}

// The app's icon, from the manifest the web package writes (its files are named by their content).
let icon
async function appIcon() {
  if (icon !== undefined) return icon
  try {
    const manifest = await (await fetch('/manifest.webmanifest')).json()
    const icons = Array.isArray(manifest.icons) ? manifest.icons : []
    const best = icons.find(entry => entry.sizes === '192x192') ?? icons[0]
    icon = best ? new URL(best.src, self.location.origin + '/').href : null
  } catch {
    icon = null
  }
  return icon
}

self.addEventListener('push', event => {
  let notice = null
  try { notice = event.data ? event.data.json() : null } catch { /* not a Postroom notice */ }
  if (!notice || typeof notice.title !== 'string') return
  event.waitUntil(appIcon().then(image => self.registration.showNotification(notice.title, {
    body: typeof notice.body === 'string' ? notice.body : '',
    tag: typeof notice.id === 'string' ? notice.id : undefined,
    icon: image ?? undefined,
    data: { id: notice.id, url: appPath(notice.url) },
  })))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const { id, url } = event.notification.data ?? {}
  const path = appPath(url)
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const page = pages.find(client => new URL(client.url).origin === self.location.origin)
    if (page) {
      await page.focus()
      page.postMessage({ type: 'postroom.open', id, url: path })
      return
    }
    await self.clients.openWindow(path)
  })())
})
