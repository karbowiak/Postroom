import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { authDb, registerAccount, digest } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { publishEvent } from '../server/lib/events'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()

// Disposable tenant and synthetic browser push only. No real IMAP/DAV writes,
// notification permission changes in the user's browser, or external push sends.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
function chromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM) return process.env.PLAYWRIGHT_CHROMIUM
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright')
  const versions = existsSync(cache)
    ? readdirSync(cache)
        .filter(name => /^chromium-\d+$/.test(name))
        .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    : []
  for (const version of versions) {
    for (const binary of [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-linux64/chrome',
      'chrome-linux/chrome',
    ]) {
      const path = join(cache, version, binary)
      if (existsSync(path)) return path
    }
  }
  throw new Error('Install Chromium with bunx playwright-core install chromium, or set PLAYWRIGHT_CHROMIUM.')
}
const executablePath = chromiumExecutable()
const account = await registerAccount({
  host: '127.0.0.1',
  port: 1,
  user: `notifications-${randomUUID()}@example.test`,
  password: '',
})
const token = randomUUID()
await authDb()
  .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
  .run(digest(token), account.id, account.email, Date.now() + 600_000)
const curve = createECDH('prime256v1')
curve.generateKeys()
const subscription = {
  endpoint: `https://fcm.googleapis.com/fcm/send/fixture-${randomUUID()}`,
  expirationTime: null,
  keys: { p256dh: curve.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
}
await withAccount(account.id, async () => {
  await db()
    .prepare("INSERT INTO mailboxes(path,name,uid_validity,synced_at) VALUES('INBOX','Inbox','20',?)")
    .run(new Date().toISOString())
})
const browser = await chromium.launch({ executablePath, headless: true })
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  colorScheme: 'dark',
  permissions: ['notifications'],
})
const errors: string[] = []
let registrationId = ''
try {
  await context.addCookies([
    { name: 'imapmcp_session', value: token, url: base, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(value => {
    const make = (): PushSubscription => ({
      ...value,
      expirationTime: null,
      options: {
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.from(atob(sessionStorage.getItem('fixture-vapid') || ''), c =>
          c.charCodeAt(0),
        ).buffer,
      },
      toJSON: () => value,
      getKey: name => Uint8Array.from(atob(value.keys[name]), c => c.charCodeAt(0)).buffer,
      unsubscribe: async () => {
        sessionStorage.removeItem('fixture-subscribed')
        return true
      },
    })
    PushManager.prototype.getSubscription = async () =>
      sessionStorage.getItem('fixture-subscribed') ? make() : null
    PushManager.prototype.subscribe = async options => {
      const key = options?.applicationServerKey as Uint8Array
      sessionStorage.setItem('fixture-vapid', btoa(String.fromCharCode(...key)))
      sessionStorage.setItem('fixture-subscribed', 'true')
      return make()
    }
  }, subscription)
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  const cdp = await context.newCDPSession(page)
  cdp.on('ServiceWorker.workerRegistrationUpdated', event => {
    const registration = event.registrations.find(row => row.scopeURL === base + '/' && !row.isDeleted)
    if (registration) registrationId = registration.registrationId
  })
  await cdp.send('ServiceWorker.enable')
  await page.goto(base + '/settings/notifications')
  await page.getByRole('button', { name: 'Enable notifications', exact: true }).click()
  await page.getByText('Notifications enabled for this browser.', { exact: true }).waitFor()
  const id = hash(subscription.endpoint)
  const row = await authDb()
    .prepare('SELECT account_id,preview,always_notify FROM push_subscriptions WHERE id=?')
    .get(id)
  assert.deepEqual(row, { account_id: account.id, preview: 0, always_notify: 0 })
  const worker = context.serviceWorkers()[0]!
  assert.ok(worker, 'Notification service worker registered')
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.active)
  await worker.evaluate(() => {
    const scope = self as typeof self & {
      registration: { showNotification: (title: string, options: NotificationOptions) => Promise<void> }
      fixtureNotifications: { title: string; body?: string; tag?: string }[]
    }
    const show = scope.registration.showNotification.bind(scope.registration)
    scope.fixtureNotifications = []
    scope.registration.showNotification = async (title: string, options: NotificationOptions) => {
      await show(title, options)
      scope.fixtureNotifications.push({ title, body: options.body, tag: options.tag })
    }
  })
  const payload = {
    id: 'fixture-' + randomUUID(),
    accountId: account.id,
    title: 'Private fixture sender',
    body: 'Private fixture subject',
    url: '/mail/inbox',
    expiresAt: Date.now() + 60_000,
  }
  assert.ok(registrationId, 'Browser reported service worker registration')
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin: base,
    registrationId,
    data: JSON.stringify(payload),
  })
  await page.waitForTimeout(500)
  const displayed = await worker.evaluate(
    () =>
      (
        self as typeof self & {
          fixtureNotifications: {
            title: string
            body: string
            tag: string
          }[]
        }
      ).fixtureNotifications,
  )
  assert.ok(displayed.length, 'Push handler completed showNotification')
  assert.equal(displayed[0]!.title, 'Postroom')
  assert.equal(displayed[0]!.body, 'New mail in your Inbox.')
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin: base,
    registrationId,
    data: JSON.stringify(payload),
  })
  await page.waitForTimeout(250)
  const receipts = await worker.evaluate(async () => {
    const open = indexedDB.open('postroom-notifications', 1)
    const database = await new Promise<IDBDatabase>(resolve => {
      open.onsuccess = () => resolve(open.result)
    })
    const request = database.transaction('receipts').objectStore('receipts').count()
    return new Promise<number>(resolve => {
      request.onsuccess = () => {
        database.close()
        resolve(request.result)
      }
    })
  })
  assert.equal(receipts, 1, 'Repeated push shares one persisted receipt')
  await page.getByRole('switch', { name: 'Show sender and message preview' }).click()
  await page.getByText('Notification preferences saved.', { exact: true }).waitFor()
  assert.equal(
    (
      (await authDb().prepare('SELECT preview FROM push_subscriptions WHERE id=?').get(id)) as {
        preview: number
      }
    ).preview,
    1,
  )
  await page.route('**/api/settings/notifications/test', route =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Synthetic push service outage. Try again.' }),
    }),
  )
  await page.getByRole('button', { name: 'Send test notification', exact: true }).click()
  await page.getByText('Synthetic push service outage. Try again.', { exact: true }).waitFor()
  mkdirSync('.impeccable/review', { recursive: true })
  await page.screenshot({ path: '.impeccable/review/notifications-desktop.png' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: '.impeccable/review/notifications-mobile.png' })
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    'Mobile layout fits',
  )
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto(base + '/mail/inbox')
  await page.locator('[title*="Browser updates: live"]').waitFor()
  await page.waitForTimeout(700)
  await page.evaluate(() => {
    let visible = true
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (visible ? 'visible' : 'hidden'),
    })
    Object.assign(window, {
      fixtureVisibility: (value: boolean) => {
        visible = value
        document.dispatchEvent(new Event('visibilitychange'))
      },
    })
    ;(window as Window & { fixtureVisibility?: (visible: boolean) => void }).fixtureVisibility!(false)
  })
  let backgroundRequests = 0
  const count = (request: { url(): string }) => {
    if (/\/api\/(?:status|tags|mail)(?:[/?]|$)/.test(request.url())) backgroundRequests++
  }
  page.on('request', count)
  await withAccount(account.id, async () => {
    for (let index = 0; index < 20; index++) await publishEvent('mail', { kind: 'indexed', ids: [1] })
  })
  await page.waitForTimeout(1200)
  assert.equal(backgroundRequests, 0, 'Hidden tab defers UI refresh requests')
  await withAccount(account.id, async () => {
    const mailbox = (
      (await db().prepare("SELECT id FROM mailboxes WHERE path='INBOX'").get()) as { id: number }
    ).id
    await db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,subject,sender,date,content_hash,indexed_at) VALUES(?,1,'Resumed fixture message','Fixture sender',?,?,?)",
      )
      .run(mailbox, new Date().toISOString(), hash('resume-fixture'), new Date().toISOString())
    await publishEvent('mail', { kind: 'indexed', ids: [1] })
  })
  await page.evaluate(() =>
    (window as Window & { fixtureVisibility?: (visible: boolean) => void }).fixtureVisibility!(true),
  )
  await page.getByText('Resumed fixture message', { exact: true }).waitFor()
  assert.ok(backgroundRequests > 0, 'Returning refreshes current Inbox')
  page.off('request', count)
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
  await cdp.send('Page.setWebLifecycleState', { state: 'active' })
  await page.locator('[title*="Browser updates: live"]').waitFor()
  await page.goto(base + '/settings/notifications')
  await page.getByRole('button', { name: 'Disable notifications', exact: true }).click()
  await page.getByText('Notifications disabled for this browser.', { exact: true }).waitFor()
  assert.equal(await authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get(id), null)
  await page.getByRole('button', { name: 'Enable notifications', exact: true }).click()
  await page.getByText('Notifications enabled for this browser.', { exact: true }).waitFor()
  await authDb()
    .prepare('UPDATE push_subscriptions SET session_hash=? WHERE id=?')
    .run(digest('old-session'), id)
  await page.reload()
  await page.getByRole('button', { name: 'Disable notifications', exact: true }).waitFor()
  assert.equal(
    (
      (await authDb().prepare('SELECT session_hash FROM push_subscriptions WHERE id=?').get(id)) as {
        session_hash: string
      }
    ).session_hash,
    digest(token),
    'Reload rebound the opted-in device to the current login',
  )
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/login')
  assert.equal(
    await authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get(id),
    null,
    'Signing out revoked this device',
  )
  assert.deepEqual(errors, [], 'No browser runtime errors')
  console.log(
    JSON.stringify(
      {
        settings: 'enable, previews, error, disable and sign-out revocation verified',
        serviceWorker: 'synthetic browser push displayed with private preview and durable deduplication',
        background: '20 events caused zero hidden UI fetches; Inbox refreshed on return',
        lifecycle: 'freeze/resume reconnected',
        responsive: 'desktop and mobile captured',
        externalPush: 'not exercised; requires real browser opt-in',
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()

  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  await closePostgres()
}
