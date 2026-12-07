import { describe, expect, it, vi } from 'vitest'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import {
  notificationDevices,
  removePushSubscription,
  savePushSubscription,
  subscriptions,
} from '../server/lib/push-subscriptions'
import { claimDesktopNotifications, testPush } from '../server/lib/notifications'

const account = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'devices@example.test',
  password: '',
})
const other = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'other-devices@example.test',
  password: '',
})
const browserSession = digest(`devices-browser-${randomUUID()}`)
const phoneSession = digest(`devices-phone-${randomUUID()}`)
const desktopSession = digest(`devices-desktop-${randomUUID()}`)
const firefox = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0'

async function session(hash: string, userAgent: string) {
  const now = Date.now()
  await authDb()
    .prepare(
      'INSERT INTO sessions(token_hash,account_id,email,expires_at,created_at,last_seen_at,user_agent) VALUES(?,?,?,?,?,?,?)',
    )
    .run(hash, account.id, account.email, now + 3_600_000, now, now, userAgent)
}
function keys(endpoint: string) {
  const curve = createECDH('prime256v1')
  curve.generateKeys()
  return {
    endpoint,
    keys: { p256dh: curve.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  }
}

await session(browserSession, firefox)
await session(desktopSession, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')
const browser = await account.run(() =>
  savePushSubscription(
    { subscription: keys('https://fcm.googleapis.com/fcm/send/devices-browser'), preview: true },
    browserSession,
  ),
)
const phone = await account.run(() =>
  savePushSubscription(
    { transport: 'unifiedpush', subscription: keys('https://ntfy.sh/upSyntheticTopic') },
    phoneSession,
  ),
)
const desktop = await account.run(() =>
  savePushSubscription(
    { transport: 'desktop', subscription: { installation: randomUUID() }, alwaysNotify: true },
    desktopSession,
  ),
)
const foreign = await other.run(() =>
  savePushSubscription(
    { subscription: keys('https://fcm.googleapis.com/fcm/send/devices-other') },
    digest('devices-other'),
  ),
)

describe('notification devices', () => {
  it('lists only the current user’s devices, with names and without delivery secrets', async () => {
    const devices = await account.run(() => notificationDevices(browserSession))
    expect(devices.map(device => device.id).sort()).toEqual([browser.id, phone.id, desktop.id].sort())
    expect(devices[0]).toMatchObject({
      id: browser.id,
      name: 'Firefox on macOS',
      kind: 'browser',
      route: 'web',
      routeLabel: 'Web Push',
      current: true,
      preview: true,
      alwaysNotify: false,
      lastUsedAt: null,
      error: null,
    })
    expect(devices.find(device => device.id === phone.id)).toMatchObject({
      name: 'Android phone',
      kind: 'android',
      route: 'unifiedpush',
      routeLabel: 'UnifiedPush · ntfy',
      current: false,
    })
    expect(devices.find(device => device.id === desktop.id)).toMatchObject({
      name: 'Postroom desktop on Windows',
      kind: 'desktop',
      alwaysNotify: true,
    })
    const text = JSON.stringify(devices)
    for (const secret of ['endpoint', 'fcm.googleapis.com', 'ntfy.sh', 'p256dh', 'auth', 'session', 'keys']) {
      expect(text).not.toContain(secret)
    }
    expect(devices.some(device => device.id === foreign.id)).toBe(false)
  })

  it('removes only the current user’s own device', async () => {
    await account.run(() => removePushSubscription(foreign.id))
    expect((await other.run(() => subscriptions())).map(row => row.id)).toContain(foreign.id)
    const extra = await account.run(() =>
      savePushSubscription(
        { subscription: keys('https://fcm.googleapis.com/fcm/send/devices-extra') },
        digest('devices-extra'),
      ),
    )
    await account.run(() => removePushSubscription(extra.id))
    expect((await account.run(() => notificationDevices())).map(device => device.id)).not.toContain(extra.id)
  })

  it('tests one device of the current user and records a failure on that device', async () => {
    const send = vi.fn().mockResolvedValue({})
    const fcm = vi.fn()
    await expect(account.run(() => testPush(phone.id, send, fcm))).resolves.toEqual({ ok: true })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toMatchObject({ endpoint: 'https://ntfy.sh/upSyntheticTopic' })
    await expect(account.run(() => testPush(foreign.id, send, fcm))).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(send).toHaveBeenCalledOnce()
    await expect(account.run(() => testPush(desktop.id, send, fcm))).resolves.toEqual({ ok: true })
    expect(send).toHaveBeenCalledOnce()
    const claim = () => account.run(() => claimDesktopNotifications(desktop.id, desktopSession, true))
    expect((await claim()).notifications).toMatchObject([
      { test: true, body: 'Notifications are working. New Inbox mail will appear here.', url: '/mail/inbox' },
    ])
    expect((await claim()).notifications).toEqual([])

    const failing = vi.fn().mockRejectedValue({ statusCode: 500 })
    await expect(account.run(() => testPush(browser.id, failing, fcm))).rejects.toMatchObject({
      statusCode: 502,
    })
    const devices = await account.run(() => notificationDevices(browserSession))
    expect(devices.find(device => device.id === phone.id)?.lastUsedAt).toEqual(expect.any(Number))
    expect(devices.find(device => device.id === browser.id)?.error).toBe('Push service returned HTTP 500.')
  })
})
