import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createECDH, randomBytes } from 'node:crypto'
import type { ImapFlow } from 'imapflow'
import { authDb, registerAccount, digest } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash, transaction } from '../server/lib/db'
import { arrivalBaseline, advanceArrivalBaseline, observeMailArrival } from '../server/lib/mail-arrivals'
import {
  pushSettings,
  pushSubscriptionSchema,
  savePushSubscription,
  removePushSubscription,
  subscriptions,
  validPushEndpoint,
} from '../server/lib/push-subscriptions'
import { processNotifications, testPush } from '../server/lib/notifications'
import { socketOpen, socketMessage, socketClose, notificationDeviceActive } from '../server/lib/live-socket'
import { syncMailbox } from '../server/lib/mail'

const account = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'notifications@example.test',
  password: '',
})
const other = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'other-notifications@example.test',
  password: '',
})
const asAccount = <T>(fn: () => T) => withAccount(account.id, fn)
let mailbox = 0
let device = ''
function subscription(suffix = 'device') {
  const curve = createECDH('prime256v1')
  curve.generateKeys()
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`,
    keys: { p256dh: curve.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  }
}
function add(
  uid: number,
  options: {
    folder?: string
    flags?: string[]
    identity?: string
    recovered?: boolean
    baseline?: number
  } = {},
) {
  const folder = options.folder || 'INBOX'
  db().prepare('INSERT OR IGNORE INTO mailboxes(path,name) VALUES(?,?)').run(folder, folder)
  const box =
    folder === 'INBOX'
      ? mailbox
      : (db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder) as { id: number }).id
  const flags = options.flags || []
  const identity = options.identity || `<notification-${uid}@example.test>`
  return transaction(() => {
    const id = Number(
      db()
        .prepare(
          "INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,snippet,date,content_hash,flags,indexed_at) VALUES(?,?,?,'Private subject','Private sender','Private preview','2026-10-31',?,?, 'now')",
        )
        .run(box, uid, identity, hash(identity), JSON.stringify(flags)).lastInsertRowid,
    )
    observeMailArrival({
      mailboxId: box,
      folder,
      validity: '20',
      uid,
      baseline: options.baseline ?? 10,
      id,
      messageId: identity,
      contentHash: hash(identity),
      flags,
      recovered: !!options.recovered,
    })
    return id
  })
}
function pending() {
  db().prepare('UPDATE push_deliveries SET available_at=0').run()
}
function arrivals() {
  return db().prepare('SELECT * FROM mail_arrivals').all()
}
beforeEach(() =>
  asAccount(() => {
    db().exec(
      'DELETE FROM mailboxes;DELETE FROM mail_arrivals;DELETE FROM mail_notification_seen;DELETE FROM live_events;DELETE FROM leases;',
    )
    authDb().prepare('DELETE FROM push_subscriptions WHERE account_id IN (?,?)').run(account.id, other.id)
    mailbox = Number(
      db().prepare("INSERT INTO mailboxes(path,name,uid_validity) VALUES('INBOX','Inbox','20')").run()
        .lastInsertRowid,
    )
    device = savePushSubscription(
      pushSubscriptionSchema.parse({ subscription: subscription() }),
      digest('push-session'),
    ).id
  }),
)
afterAll(() => {
  for (const row of [account, other]) {
    withAccount(row.id, () => db().close())
    authDb().prepare('DELETE FROM accounts WHERE id=?').run(row.id)
  }
})
describe('Inbox arrival eligibility', () => {
  it('baselines an initial descending/partial import, including an empty Inbox', () =>
    asAccount(() => {
      expect(arrivalBaseline(mailbox, '20', [1, 2, 3])).toBe(3)
      add(3, { baseline: 3 })
      add(1, { baseline: 3 })
      expect(arrivalBaseline(mailbox, '20', [1, 2, 3, 4])).toBe(3)
      add(4, { baseline: 3 })
      add(2, { baseline: 3 })
      expect(arrivals()).toHaveLength(1)
      advanceArrivalBaseline(mailbox, '20', [1, 2, 3, 4])
      expect(arrivalBaseline(mailbox, '20', [1, 2, 3, 4])).toBe(4)
      expect(arrivalBaseline(mailbox, '21', [10, 20])).toBe(20)
      expect(arrivalBaseline(mailbox, '22', [])).toBe(0)
    }))
  it('excludes other folders, flags, backfills and previously observed moves', () =>
    asAccount(() => {
      add(11, { folder: 'Junk' })
      add(12, { flags: ['\\Seen'] })
      add(13, { flags: ['\\Deleted'] })
      add(14, { flags: ['\\Draft'] })
      add(2)
      add(15, { recovered: true })
      add(16, { folder: 'Archive', identity: '<moved@example.test>' })
      add(17, { identity: '<moved@example.test>' })
      expect(arrivals()).toHaveLength(0)
      add(18)
      expect(arrivals()).toHaveLength(1)
    }))
  it('keeps message indexing, deduplication and queue creation atomic', () =>
    asAccount(() => {
      expect(() =>
        transaction(() => {
          add(11)
          throw new Error('rollback')
        }),
      ).toThrow('rollback')
      expect(arrivals()).toHaveLength(0)
      add(11)
      expect(arrivals()).toHaveLength(1)
      expect(db().prepare('SELECT * FROM push_deliveries').all()).toHaveLength(1)
    }))
  it('uses the actual sync path without announcing a UIDVALIDITY reset or initial import', () =>
    asAccount(async () => {
      let uids = [1, 2]
      let validity = 20n
      const client = {
        mailbox: { uidValidity: validity, exists: uids.length },
        getMailboxLock: async () => ({ release() {} }),
        search: async () => uids,
        async *fetch(request: number[] | string, query: { source?: boolean }) {
          for (const uid of typeof request === 'string' ? uids : request) {
            yield {
              uid,
              flags: new Set(),
              internalDate: new Date(),
              size: 100,
              ...(query.source
                ? {
                    source: Buffer.from(
                      `From: test@example.test\r\nTo: me@example.test\r\nMessage-ID: <sync-${validity}-${uid}@example.test>\r\nSubject: Test ${uid}\r\n\r\nHello ${uid}`,
                    ),
                  }
                : {}),
            }
          }
        },
      }
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(arrivals()).toHaveLength(0)
      uids = [1, 2, 3]
      client.mailbox.exists = 3
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(arrivals()).toHaveLength(1)
      validity = 21n
      client.mailbox.uidValidity = validity
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(arrivals()).toHaveLength(1)
    }))
})
describe('Web Push delivery', () => {
  it('persists VAPID keys, exposes only the public key and isolates devices by account', () =>
    asAccount(() => {
      const settings = pushSettings(device)
      expect(settings.publicKey).toBe(pushSettings(device).publicKey)
      expect(settings).not.toHaveProperty('privateKey')
      withAccount(other.id, () => {
        expect(pushSettings(device).enabled).toBe(false)
        expect(subscriptions()).toEqual([])
        removePushSubscription(device)
      })
      expect(pushSettings(device).enabled).toBe(true)
    }))
  it('restricts push endpoints and rejects malformed encryption keys', () =>
    asAccount(() => {
      for (const endpoint of [
        'http://fcm.googleapis.com/x',
        'https://127.0.0.1/x',
        'https://fcm.googleapis.com.evil.test/x',
        'https://user:pass@fcm.googleapis.com/x',
        'https://fcm.googleapis.com:444/x',
      ]) {
        expect(validPushEndpoint(endpoint)).toBe(false)
      }
      expect(validPushEndpoint('https://web.push.apple.com/device/x')).toBe(true)
      expect(validPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true)
      const invalid = { ...subscription(), keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } }
      expect(() =>
        savePushSubscription({ subscription: invalid, preview: false, alwaysNotify: false }, 'session'),
      ).toThrow('Invalid browser')
    }))
  it('sends once with private previews by default, and retries transient failures durably', () =>
    asAccount(async () => {
      add(11)
      pending()
      const send = vi.fn().mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue({ statusCode: 201 })
      await processNotifications(send)
      expect(db().prepare('SELECT state,attempts FROM push_deliveries').get()).toEqual({
        state: 'queued',
        attempts: 1,
      })
      pending()
      await processNotifications(send)
      await processNotifications(send)
      expect(send).toHaveBeenCalledTimes(2)
      const payload = JSON.parse(send.mock.calls[1]![1])
      expect(payload).toMatchObject({
        accountId: account.id,
        title: 'Postroom',
        body: 'New mail in your Inbox.',
      })
      expect(JSON.stringify(payload)).not.toContain('Private')
      expect(db().prepare('SELECT state FROM push_deliveries').get()).toEqual({ state: 'sent' })
    }))
  it('drops expired subscriptions and does not send queued alerts after revoke or read', () =>
    asAccount(async () => {
      add(11)
      pending()
      const expired = vi.fn().mockRejectedValue({ statusCode: 410 })
      await processNotifications(expired)
      expect(pushSettings(device).enabled).toBe(false)
      const send = vi.fn().mockResolvedValue({})
      device = savePushSubscription(
        pushSubscriptionSchema.parse({ subscription: subscription('fresh') }),
        'session',
      ).id
      const read = add(12)
      db()
        .prepare('UPDATE messages SET flags=? WHERE id=?')
        .run(JSON.stringify(['\\Seen']), read)
      pending()
      await processNotifications(send)
      expect(send).not.toHaveBeenCalled()
      add(13)
      removePushSubscription(device)
      pending()
      await processNotifications(send)
      expect(send).not.toHaveBeenCalled()
    }))
  it('suppresses foreground alerts per device but always sends an explicit test', () =>
    asAccount(async () => {
      authDb()
        .prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?,?)')
        .run(digest('push-session'), account.id, account.email, Date.now() + 60000)
      const peer = {
        id: 'push-presence',
        request: new Request('http://localhost:3010/live', {
          headers: { Origin: 'http://localhost:3010', Cookie: 'imapmcp_session=push-session' },
        }),
        context: {},
        send() {},
        close() {},
      }
      socketOpen(peer)
      try {
        socketMessage(peer, {
          text: () => JSON.stringify({ type: 'presence', subscriptionId: device, active: true }),
        })
        expect(notificationDeviceActive(account.id, device)).toBe(true)
        expect(notificationDeviceActive(other.id, device)).toBe(false)
        add(11)
        pending()
        const send = vi.fn().mockResolvedValue({})
        await processNotifications(send)
        expect(send).not.toHaveBeenCalled()
        await testPush(device, send)
        expect(send).toHaveBeenCalledTimes(1)
        socketMessage(peer, {
          text: () => JSON.stringify({ type: 'presence', subscriptionId: device, active: false }),
        })
        add(12)
        pending()
        await processNotifications(send)
        expect(send).toHaveBeenCalledTimes(2)
      } finally {
        socketClose(peer)
      }
    }))
})
