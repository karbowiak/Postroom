import { expect, test } from 'nsh/test'
import { createApi } from '../api/client'
import { createFixtureServer } from '../fixtures/server'
import { createFixtureStore } from '../fixtures/store'
import { createCore } from '../state/core'
import { createDeviceNotifications } from '../state/notifications'
import type { NotificationHost, Permission } from '../state/notifications'

/** A notification host that records what the app shows, with the permission the system would give. */
function fakeHost(granting: Permission = 'granted') {
  const shown: { id: string; title: string; body: string }[] = []
  const badges: number[] = []
  let press: (id: string) => void = () => {}
  let permission: Permission = 'default'
  let active = false
  const host: NotificationHost = {
    kind: 'desktop',
    permission: async () => permission,
    requestPermission: async () => (permission = granting),
    show: async notice => { shown.push(notice); return true },
    onPress: listener => { press = listener; return () => {} },
    setBadge: count => { badges.push(count) },
    active: () => active,
  }
  return { host, shown, badges, press: (id: string) => press(id), front: (on: boolean) => { active = on } }
}

function setup(granting?: Permission) {
  const store = createFixtureStore()
  const core = createCore({ api: createApi(createFixtureServer({ store }).transport) })
  const fake = fakeHost(granting)
  return { store, core, fake, notifications: createDeviceNotifications(core, fake.host, true) }
}

const notice = (id: string, url = '/mail/4') => ({ id, accountId: '1', title: 'June Lin', body: 'Two stops for your weekend', url, expiresAt: 0 })

test('turning notifications on asks for the permission and registers this desktop installation', async () => {
  const { store, notifications } = setup()
  await notifications.enable(true)
  expect(notifications.permission()).toBe('granted')
  const id = notifications.device()!
  expect(id.startsWith('desktop-')).toBe(true)
  expect(store.settings.devices.find(device => device.id === id)?.current).toBe(true)
  // A changed choice reaches the registered device.
  await notifications.choose({ preview: false })
  expect(store.settings.devices.find(device => device.id === id)?.preview).toBe(false)
  // Off: the device goes.
  await notifications.enable(false)
  expect(notifications.device()).toBe(null)
  expect(store.settings.devices.some(device => device.id === id)).toBe(false)
})

test('a refused permission registers nothing', async () => {
  const { store, notifications } = setup('denied')
  const before = store.settings.devices.length
  await notifications.enable(true)
  expect(notifications.permission()).toBe('denied')
  expect(notifications.device()).toBe(null)
  expect(store.settings.devices.length).toBe(before)
})

test('shows the claimed notices, counts unread mail and opens the pressed one', async () => {
  const { store, core, fake, notifications } = setup()
  await notifications.enable(true)
  const id = notifications.device()!
  store.settings.desktopNotices[id] = [notice('n1')]
  await notifications.claim(id)
  expect(fake.shown).toEqual([{ id: 'n1', title: 'June Lin', body: 'Two stops for your weekend' }])
  expect(fake.badges.at(-1)! > 0).toBe(true)
  fake.press('n1')
  expect(core.path()).toBe('/mail/4')
})

test('in front, notices wait unless the device always notifies', async () => {
  const { store, fake, notifications } = setup()
  await notifications.enable(true)
  const id = notifications.device()!
  fake.front(true)
  store.settings.desktopNotices[id] = [notice('n1')]
  await notifications.claim(id)
  expect(fake.shown).toEqual([])
  await notifications.choose({ alwaysNotify: true })
  store.settings.desktopNotices[id] = [notice('n2')]
  await notifications.claim(id)
  expect(fake.shown.map(shown => shown.id)).toEqual(['n2'])
})

/** A browser's host: Web Push subscriptions for the server's key, presses with the notice's path. */
function browserHost() {
  const fake = fakeHost()
  const keys: string[] = []
  let unsubscribed = 0
  let press: (id: string, url?: string) => void = () => {}
  const host: NotificationHost = {
    ...fake.host,
    kind: 'browser',
    onPress: listener => { press = listener; return () => {} },
    subscribe: async publicKey => {
      keys.push(publicKey)
      return { transport: 'web', subscription: { endpoint: 'https://push.example.test/send/abc123', expirationTime: null, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } } }
    },
    unsubscribe: async () => { unsubscribed++ },
  }
  return { host, keys, unsubscribed: () => unsubscribed, press: (id: string, url?: string) => press(id, url) }
}

test('a browser registers its Web Push subscription for the server key, and drops it when turned off', async () => {
  const store = createFixtureStore()
  const core = createCore({ api: createApi(createFixtureServer({ store }).transport) })
  const browser = browserHost()
  const notifications = createDeviceNotifications(core, browser.host, true)
  expect(notifications.kind).toBe('browser')
  await notifications.enable(true)
  expect(browser.keys.length > 0 && browser.keys.every(key => key === store.settings.push.publicKey)).toBe(true)
  const device = store.settings.devices.find(d => d.id === notifications.device())!
  expect(device.route).toBe('web')
  expect(device.kind).toBe('browser')
  // The service worker shows the notices; a press in an open tab names the path to open.
  browser.press('n1', '/calendar/event-3')
  expect(core.path()).toBe('/calendar/event-3')
  await notifications.enable(false)
  expect(browser.unsubscribed()).toBe(1)
  expect(store.settings.devices.some(d => d.id === device.id)).toBe(false)
})

test('a test notice goes to this device, once it is registered', async () => {
  const { store, notifications } = setup()
  await expect(notifications.test()).rejects.toThrow('Turn on notifications on this device first.')
  await notifications.enable(true)
  await notifications.test()
  expect(store.settings.devices.find(device => device.id === notifications.device())?.lastUsedAt).not.toBe(null)
})
