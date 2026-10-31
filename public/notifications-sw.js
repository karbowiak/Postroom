/* Notification-only service worker. Mail and authenticated responses are never cached. */
function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('postroom-notifications', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('settings')
      request.result.createObjectStore('receipts')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
async function settings(value) {
  const db = await database()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', value === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('settings')
      const request = value === undefined ? store.get('device') : store.put(value, 'device')
      tx.oncomplete = () => resolve(request.result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
async function claim(id, expiresAt) {
  const db = await database()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('receipts', 'readwrite')
      const store = tx.objectStore('receipts')
      let fresh = false
      const request = store.get(id)
      request.onsuccess = () => {
        fresh = !request.result
        if (fresh) store.put(expiresAt, id)
        const cursor = store.openCursor()
        cursor.onsuccess = () => {
          const row = cursor.result
          if (!row) return
          if (row.value < Date.now()) row.delete()
          row.continue()
        }
      }
      tx.oncomplete = () => resolve(fresh)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('message', event => {
  if (event.data?.type !== 'configure') return
  event.waitUntil(
    settings(event.data.config).then(
      () => event.ports[0]?.postMessage({ ok: true }),
      () => event.ports[0]?.postMessage({ ok: false }),
    ),
  )
})
self.addEventListener('push', event => {
  event.waitUntil(
    (async () => {
      const data = event.data?.json()
      const config = await settings()
      if (
        !data ||
        !config ||
        data.accountId !== config.accountId ||
        typeof data.id !== 'string' ||
        !Number.isFinite(data.expiresAt) ||
        data.expiresAt <= Date.now() ||
        !/^\/mail\/(?:\d+|inbox)$/.test(data.url) ||
        !(await claim(data.id, data.expiresAt))
      )
        return
      const test = data.id.startsWith('test-')
      await self.registration.showNotification(config.preview || test ? data.title : 'Postroom', {
        body: config.preview || test ? data.body : 'New mail in your Inbox.',
        tag: 'postroom-' + data.accountId + '-' + data.id,
        icon: '/icons/postroom-192.png',
        badge: '/icons/postroom-192.png',
        data: { url: data.url, accountId: data.accountId },
      })
    })(),
  )
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(
    (async () => {
      const config = await settings()
      const data = event.notification.data
      if (!config || config.accountId !== data?.accountId || !/^\/mail\/(?:\d+|inbox)$/.test(data.url)) return
      const url = new URL(data.url, self.location.origin).href
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const client = windows.find(window => new URL(window.url).origin === self.location.origin)
      if (client) {
        await client.navigate(url)
        await client.focus()
      } else await self.clients.openWindow(url)
    })(),
  )
})
