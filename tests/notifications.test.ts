import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createECDH, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as webpush from 'web-push'
import type { ImapFlow } from 'imapflow'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash, transaction } from '../server/lib/db'
import {
  announceReadyArrivals,
  arrivalBaseline,
  advanceArrivalBaseline,
  observeMailArrival,
} from '../server/lib/mail-arrivals'
import { MAIL_ARRIVAL_HOLD_MS } from '../server/lib/mail-arrival-readiness'
import {
  pushSettings,
  pushSubscriptionSchema,
  savePushSubscription,
  removePushSubscription,
  subscriptions,
  validPushEndpoint,
} from '../server/lib/push-subscriptions'
import { claimDesktopNotifications, processNotifications, testPush } from '../server/lib/notifications'
import {
  aiSettings,
  claimClassification,
  enqueueClassification,
  finishClassification,
  saveAISettings,
} from '../server/lib/ai'
import { bundleCounts, changeTags, listTags, saveTag, serverKeywords } from '../server/lib/tags'
import { listBundleMembers, listGroupedMail } from '../server/lib/mail-grouped'
import { getMail, listMail, searchMail } from '../server/lib/search'
import { claimJobs } from '../server/lib/job-queue'
import { eventsSince } from '../server/lib/events'
import { status } from '../server/lib/status'
import { createMailAccount } from '../server/lib/mail-accounts'
import {
  socketOpen,
  socketMessage,
  socketClose,
  notificationDeviceActive,
  stopSocketHub,
} from '../server/lib/live-socket'
import { syncMailbox } from '../server/lib/mail'
import { databaseActivity } from '../server/lib/database-activity'
import type { LiveMessage } from '../shared/live'
const account = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'notifications@example.test',
  password: 'fixture',
})
const other = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'other-notifications@example.test',
  password: 'fixture',
})
const asAccount = account.run
const desktopSession = digest('desktop-session')
const desktopRegistration = () => ({
  transport: 'desktop' as const,
  subscription: { installation: randomUUID() },
})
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
async function add(
  uid: number,
  options: {
    folder?: string
    flags?: string[]
    identity?: string
    recovered?: boolean
    baseline?: number
    mailboxId?: number
    classify?: boolean
  } = {},
) {
  const folder = options.folder || 'INBOX'
  await db()
    .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    .run(await testMailAccountId(), folder, folder)
  const box =
    options.mailboxId ??
    (folder === 'INBOX'
      ? mailbox
      : (
          (await db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder)) as {
            id: number
          }
        ).id)
  const flags = options.flags || []
  const identity = options.identity || `<notification-${uid}@example.test>`
  return await transaction(async () => {
    const id = Number(
      (
        await db()
          .prepare(
            "INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,snippet,date,content_hash,flags,indexed_at) VALUES(?,?,?,'Private subject','Private sender','Private preview','2026-10-31',?,?, 'now')",
          )
          .run(box, uid, identity, hash(identity), JSON.stringify(flags))
      ).lastInsertRowid,
    )
    if (options.classify) {
      const settings = await aiSettings()
      if (settings.enabled) await enqueueClassification([id], settings)
    }
    await observeMailArrival({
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
async function pending() {
  await db().prepare("UPDATE work_items SET available_at=0 WHERE kind='notify'").run()
}
async function arrivals() {
  return await db().prepare('SELECT * FROM mail_arrivals').all()
}
async function arrivalEvents() {
  return (await eventsSince(0)).filter(event => event.topic === 'mail' && event.payload.kind === 'arrived')
}
async function desktopPeer(token: string, subscriptionId: string) {
  await authDb()
    .prepare(
      'INSERT INTO sessions(token_hash,account_id,email,expires_at) VALUES(?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET expires_at=excluded.expires_at',
    )
    .run(digest(token), account.id, account.email, Date.now() + 60_000)
  const wake = vi.fn()
  const peer = {
    id: token,
    request: new Request('http://localhost:3010/live', {
      headers: { Origin: 'http://localhost:3010', Cookie: `imapmcp_session=${token}` },
    }),
    context: {},
    send(message: LiveMessage) {
      if (message.type === 'desktop-notifications') wake(message.subscriptionId)
    },
    close() {},
  }
  await socketOpen(peer)
  await socketMessage(peer, {
    text: () => JSON.stringify({ type: 'presence', subscriptionId, active: false, visible: false }),
  })
  return wake
}
beforeEach(
  async () =>
    await asAccount(async () => {
      await db().exec(
        'DELETE FROM mailboxes;DELETE FROM mail_arrivals;DELETE FROM work_items;DELETE FROM mail_annotations;DELETE FROM mail_notification_seen;DELETE FROM live_events;DELETE FROM leases;',
      )
      await authDb()
        .prepare('DELETE FROM push_subscriptions WHERE account_id IN (?,?)')
        .run(account.id, other.id)
      await authDb()
        .prepare("DELETE FROM queue.jobs WHERE account_id=? AND name='ai:classify'")
        .run(account.id)
      mailbox = Number(
        (
          await db()
            .prepare(
              "INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'INBOX','Inbox','20')",
            )
            .run(await testMailAccountId())
        ).lastInsertRowid,
      )
      device = (
        await savePushSubscription(
          pushSubscriptionSchema.parse({ subscription: subscription() }),
          digest('push-session'),
        )
      ).id
    }),
)
afterEach(() => stopSocketHub())
afterAll(async () => {
  for (const row of [account, other]) {
    withAccount(row.id, () => undefined)
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(row.id)
  }
})

describe('Desktop delivery', () => {
  it('delivers both new messages when separate Inbox folders reuse the same IMAP UID', async () =>
    await asAccount(async () => {
      const { id } = await savePushSubscription(desktopRegistration(), desktopSession)
      const wake = await desktopPeer('desktop-session', id)
      const second = await createMailAccount({
        label: '',
        email: 'second-inbox@example.test',
        host: 'mail.example.test',
        port: 993,
        security: 'tls',
        user: 'second-inbox@example.test',
        password: 'fixture',
      })
      const box = await db()
        .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox') RETURNING id")
        .get<{ id: number }>(second.id)
      const firstMessage = await add(16)
      const secondMessage = await add(16, { mailboxId: box!.id, identity: '<second-inbox@example.test>' })
      expect(wake).not.toHaveBeenCalled()
      expect((await claimDesktopNotifications(id, desktopSession, false)).notifications).toEqual([])
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2), { timeout: 3000 })
      const { notifications } = await claimDesktopNotifications(id, desktopSession, false)
      expect(notifications.map(notification => notification.url)).toEqual([
        `/mail/${firstMessage}`,
        `/mail/${secondMessage}`,
      ])
    }))

  it('hides a pending arrival and releases both notification routes when tagged', async () =>
    await asAccount(async () => {
      const { id } = await savePushSubscription(desktopRegistration(), desktopSession)
      const wake = await desktopPeer('desktop-session', id)
      const anotherSession = await desktopPeer('unrelated-desktop-session', id)
      const { id: tagId } = await saveTag({
        name: 'Arrival tag',
        color: 'blue',
        description: '',
        bundle: true,
      })
      const message = await add(16, { classify: true })
      await pending()
      const push = vi.fn()
      await processNotifications(push)
      expect(push).not.toHaveBeenCalled()
      expect(await claimDesktopNotifications(id, desktopSession, false)).toEqual({
        notifications: [],
        unread: 0,
      })
      expect(await listMail({ folder: 'INBOX' })).toMatchObject({ messages: [], total: 0 })
      expect((await listGroupedMail({ folder: 'INBOX' })).days).toEqual([])
      expect((await status()).mail.mailboxes).toMatchObject([{ indexed: 0, unread: 0 }])
      expect(await arrivalEvents()).toEqual([])
      expect(wake).not.toHaveBeenCalled()
      expect((await searchMail({ query: 'private' })).messages.map(row => row.id)).toEqual([message])
      expect((await getMail(message)).id).toBe(message)
      expect(
        await db().prepare("SELECT state,attempts FROM work_items WHERE kind='notify' AND scope=''").get(),
      ).toEqual({ state: 'queued', attempts: 0 })

      const job = await claimClassification()
      expect(job).toBeDefined()
      const settings = { ...(await aiSettings()), autoApply: true }
      expect(
        await finishClassification(job!, { tags: [{ tagId, score: 1, reason: 'Fixture tag' }] }, settings),
      ).toBe(true)
      expect(await listMail({ folder: 'INBOX' })).toMatchObject({
        messages: [{ id: message, tags: [{ id: tagId, state: 'accepted' }] }],
        total: 1,
      })
      expect((await listGroupedMail({ folder: 'INBOX' })).days).toMatchObject([
        { total: 1, unread: 1, rows: [{ message: { id: message, tags: [{ id: tagId }] } }] },
      ])
      expect((await status()).mail.mailboxes).toMatchObject([{ indexed: 1, unread: 1 }])
      expect(await arrivalEvents()).toMatchObject([{ payload: { ids: [message], folder: 'INBOX' } }])
      await vi.waitFor(() => expect(wake).toHaveBeenCalledExactlyOnceWith(id))
      expect(anotherSession).not.toHaveBeenCalled()
      expect(await eventsSince(0)).toContainEqual(
        expect.objectContaining({ topic: 'classification', payload: { state: 'done', ids: [message] } }),
      )
      await processNotifications(push)
      expect(push).toHaveBeenCalledTimes(1)
      expect(await arrivalEvents()).toHaveLength(1)

      const results = await Promise.all([
        claimDesktopNotifications(id, desktopSession, false),
        claimDesktopNotifications(id, desktopSession, false),
      ])
      expect(results.flatMap(result => result.notifications)).toEqual([
        expect.objectContaining({
          title: 'Postroom',
          body: 'New mail in your Inbox.',
          url: `/mail/${message}`,
        }),
      ])
      expect((await claimDesktopNotifications(id, desktopSession, false)).notifications).toEqual([])
      await expect(claimDesktopNotifications(id, digest('another session'), false)).rejects.toMatchObject({
        statusCode: 404,
      })
      await expect(
        other.run(() => claimDesktopNotifications(id, desktopSession, false)),
      ).rejects.toMatchObject({ statusCode: 404 })
      await testPush(id)
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2))
      expect(anotherSession).not.toHaveBeenCalled()
      expect((await claimDesktopNotifications(id, desktopSession, true)).notifications).toMatchObject([
        { test: true },
      ])
    }))

  it('releases untagged mail after the hold even while classification is still running', async () =>
    await asAccount(async () => {
      const { id } = await savePushSubscription(desktopRegistration(), desktopSession)
      const message = await add(16, { classify: true })
      await claimClassification()
      await pending()
      const push = vi.fn()
      expect((await listMail({})).total).toBe(0)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MAIL_ARRIVAL_HOLD_MS)
      try {
        expect(await listMail({})).toMatchObject({ messages: [{ id: message, tags: [] }], total: 1 })
        expect(await arrivalEvents()).toHaveLength(0)
        const [desktop] = await Promise.all([
          claimDesktopNotifications(id, desktopSession, false),
          processNotifications(push),
          announceReadyArrivals(),
        ])
        expect(desktop.notifications).toMatchObject([{ url: `/mail/${message}` }])
        expect(push).toHaveBeenCalledTimes(1)
        expect(await arrivalEvents()).toMatchObject([{ payload: { ids: [message] } }])
      } finally {
        clock.mockRestore()
      }
    }))

  it('excludes held tagged mail and server keywords from members and counts', async () =>
    await asAccount(async () => {
      const { id: tagId } = await saveTag({
        name: 'Bundle fixture',
        color: 'blue',
        description: '',
        bundle: true,
      })
      const old = await add(2)
      const arrival = await add(11, { classify: true, flags: ['arrival-keyword'] })
      await changeTags({ messageIds: [old, arrival], tagId, action: 'apply' })
      const input = { folder: 'INBOX', day: '2026-10-31', bundleTagId: tagId }
      expect((await listBundleMembers(input)).messages.map(row => row.id)).toEqual([old])
      expect(await bundleCounts({ folder: 'INBOX' })).toEqual([{ id: tagId, count: 1 }])
      expect((await listTags(true)).find(tag => tag.id === tagId)?.count).toBe(1)
      expect(await serverKeywords(true)).toEqual([])
      expect((await listMail({ folder: 'INBOX', tagId })).total).toBe(1)
      await db().prepare("UPDATE work_items SET state='cancelled' WHERE kind='classify'").run()
      expect((await listBundleMembers(input)).messages.map(row => row.id)).toEqual([arrival, old])
      expect(await bundleCounts({ folder: 'INBOX' })).toEqual([{ id: tagId, count: 2 }])
      expect(await serverKeywords(true)).toEqual([{ keyword: 'arrival-keyword', count: 1 }])
    }))

  it('publishes the ready event after a timeout with no registered devices', async () =>
    await asAccount(async () => {
      await removePushSubscription(device)
      const message = await add(11, { classify: true })
      expect(await arrivalEvents()).toEqual([])
      await db()
        .prepare('UPDATE mail_arrivals SET created_at=? WHERE message_id=?')
        .run(Date.now() - MAIL_ARRIVAL_HOLD_MS, message)
      await announceReadyArrivals()
      expect(await arrivalEvents()).toMatchObject([{ payload: { ids: [message] } }])
    }))

  it('lets mail through immediately with tagging off or when the message is junk', async () =>
    await asAccount(async () => {
      const settings = await aiSettings()
      try {
        await saveAISettings({ ...settings, enabled: false })
        const disabled = await add(11, { classify: true })
        await saveAISettings({ ...settings, enabled: true })
        const junk = await add(12, { classify: true, flags: ['$Junk'] })
        const archive = await add(13, { classify: true, folder: 'Archive' })
        expect((await listMail({})).messages.map(row => row.id)).toEqual([archive, junk, disabled])
        expect((await arrivalEvents()).map(event => event.payload.ids)).toEqual([[disabled], [junk]])
        await pending()
        const push = vi.fn()
        await processNotifications(push)
        expect(push).toHaveBeenCalledTimes(2)
        expect(await claimJobs(5, 'notify-test', ['ai:classify'])).toEqual([])
      } finally {
        await saveAISettings(settings)
      }
    }))

  it('uses the device preview preference and suppresses active, read and expired arrivals', async () =>
    await asAccount(async () => {
      const registration = desktopRegistration()
      const { id } = await savePushSubscription(registration, desktopSession)
      await add(17)
      await pending()
      expect((await claimDesktopNotifications(id, desktopSession, true)).notifications).toEqual([])
      expect((await claimDesktopNotifications(id, desktopSession, false)).notifications).toEqual([])
      const read = await add(18)
      await db()
        .prepare('UPDATE messages SET flags=? WHERE id=?')
        .run(JSON.stringify(['\\Seen']), read)
      const expired = await add(19)
      await db().prepare('UPDATE mail_arrivals SET expires_at=0 WHERE message_id=?').run(expired)
      const unread = await add(20)
      await pending()
      await savePushSubscription({ ...registration, preview: true, alwaysNotify: true }, desktopSession)
      expect((await claimDesktopNotifications(id, desktopSession, true)).notifications).toEqual([
        expect.objectContaining({
          title: 'Private sender',
          body: 'Private subject\nPrivate preview',
          url: `/mail/${unread}`,
        }),
      ])
    }))
})
describe('Inbox arrival eligibility', () => {
  it('baselines an initial descending/partial import, including an empty Inbox', async () =>
    await asAccount(async () => {
      expect(await arrivalBaseline(mailbox, '20', [1, 2, 3])).toBe(3)
      await add(3, { baseline: 3 })
      await add(1, { baseline: 3 })
      expect(await arrivalBaseline(mailbox, '20', [1, 2, 3, 4])).toBe(3)
      await add(4, { baseline: 3 })
      await add(2, { baseline: 3 })
      expect(await arrivals()).toHaveLength(1)
      await advanceArrivalBaseline(mailbox, '20', [1, 2, 3, 4])
      expect(await arrivalBaseline(mailbox, '20', [1, 2, 3, 4])).toBe(4)
      expect(await arrivalBaseline(mailbox, '21', [10, 20])).toBe(20)
      expect(await arrivalBaseline(mailbox, '22', [])).toBe(0)
    }))
  it('excludes other folders, flags, backfills and previously observed moves', async () =>
    await asAccount(async () => {
      await add(11, { folder: 'Junk' })
      await add(12, { flags: ['\\Seen'] })
      await add(13, { flags: ['\\Deleted'] })
      await add(14, { flags: ['\\Draft'] })
      await add(2)
      await add(15, { recovered: true })
      await add(16, { folder: 'Archive', identity: '<moved@example.test>' })
      await add(17, { identity: '<moved@example.test>' })
      expect(await arrivals()).toHaveLength(0)
      await add(18)
      expect(await arrivals()).toHaveLength(1)
    }))
  it('keeps message indexing, deduplication and queue creation atomic', async () =>
    await asAccount(async () => {
      await expect(
        async () =>
          await transaction(async () => {
            await add(11)
            throw new Error('rollback')
          }),
      ).rejects.toThrow('rollback')
      expect(await arrivals()).toHaveLength(0)
      await add(11)
      expect(await arrivals()).toHaveLength(1)
      expect(await db().prepare("SELECT * FROM work_items WHERE kind='notify'").all()).toHaveLength(1)
    }))
  it('uses the actual sync path without announcing a UIDVALIDITY reset or initial import', async () =>
    await asAccount(async () => {
      let uids = [1, 2]
      let validity = 20n
      const client = {
        mailbox: { uidValidity: validity, exists: uids.length },
        getMailboxLock: async () => ({ release() {} }),
        search: async () => uids,
        async *fetch(
          request: number[] | string,
          query: {
            source?: boolean
          },
        ) {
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
      expect(await arrivals()).toHaveLength(0)
      expect(await claimJobs(1, 'arrival-test', ['ai:classify'])).toEqual([])
      uids = [1, 2, 3]
      client.mailbox.exists = 3
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(await arrivals()).toHaveLength(1)
      expect(await claimJobs(5, 'arrival-test', ['ai:classify'])).toMatchObject([
        { name: 'ai:classify', account_id: account.id },
      ])
      expect((await claimClassification())?.identity).toMatch(/^<sync-20-3@example.test>\n/)
      expect((await claimClassification())?.identity).toMatch(/^<sync-20-2@example.test>\n/)
      uids = [1, 2, 3, 4]
      client.mailbox.exists = 4
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(await arrivals()).toHaveLength(2)
      expect(await claimJobs(5, 'another-worker', ['ai:classify'])).toEqual([])
      validity = 21n
      client.mailbox.uidValidity = validity
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      expect(await arrivals()).toHaveLength(2)
    }))
})
describe('Mailbox flag reconciliation', () => {
  it('has constant database work for unchanged flags and still applies a remote change', async () =>
    await asAccount(async () => {
      const uids = Array.from({ length: 20 }, (_, index) => index + 1)
      for (const uid of uids) await add(uid)
      await db().prepare('UPDATE mailboxes SET uid_validity=? WHERE id=?').run('20', mailbox)
      let seen = false
      const client = {
        mailbox: { uidValidity: 20n, exists: uids.length },
        getMailboxLock: async () => ({ release() {} }),
        search: async () => uids,
        async *fetch(_request: unknown, query: { source?: boolean }) {
          if (query.source) throw Error('Cached messages must not fetch their source again')
          for (const uid of uids) yield { uid, flags: new Set(seen && uid === 1 ? ['\\Seen'] : []) }
        },
      }
      const before = databaseActivity(account.id).calls
      expect(await syncMailbox(client as unknown as ImapFlow, 'INBOX')).toMatchObject({
        processed: 0,
        flagsUpdated: 0,
      })
      expect(databaseActivity(account.id).calls - before).toBeLessThan(15)
      seen = true
      expect(await syncMailbox(client as unknown as ImapFlow, 'INBOX')).toMatchObject({
        processed: 0,
        flagsUpdated: 1,
      })
      const row = await db()
        .prepare('SELECT flags FROM messages WHERE mailbox_id=? AND uid=1')
        .one<{ flags: string }>(mailbox)
      expect(JSON.parse(row.flags)).toEqual(['\\Seen'])
    }))
  it('drops messages deleted on the server while other mail actions are in flight', async () =>
    await asAccount(async () => {
      await db().prepare('DELETE FROM messages WHERE mailbox_id=?').run(mailbox)
      for (const uid of [1, 2, 3]) await add(uid)
      await db().prepare('UPDATE mailboxes SET uid_validity=? WHERE id=?').run('21', mailbox)
      const pending = await db()
        .prepare('SELECT id FROM messages WHERE mailbox_id=? AND uid=2')
        .one<{ id: number }>(mailbox)
      // A move of message 2 is still running, so its disappearance is that move, not a deletion.
      await db()
        .prepare(
          "INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at) VALUES(?,?,'move','running',?,?)",
        )
        .run(randomUUID(), randomUUID(), JSON.stringify({ messageIds: [Number(pending.id)] }), Date.now())
      const client = {
        mailbox: { uidValidity: 21n, exists: 1 },
        getMailboxLock: async () => ({ release() {} }),
        search: async () => [1],
        async *fetch() {
          yield { uid: 1, flags: new Set() }
        },
      }
      await syncMailbox(client as unknown as ImapFlow, 'INBOX')
      const left = await db()
        .prepare('SELECT uid FROM messages WHERE mailbox_id=? ORDER BY uid')
        .all<{ uid: number }>(mailbox)
      expect(left.map(row => Number(row.uid))).toEqual([1, 2])
    }))
})
describe('Web Push delivery', () => {
  it('persists VAPID keys, exposes only the public key and isolates devices by account', async () =>
    await asAccount(async () => {
      const settings = await pushSettings(device)
      expect(settings.publicKey).toBe((await pushSettings(device)).publicKey)
      expect(settings).not.toHaveProperty('privateKey')
      await withAccount(other.id, async () => {
        expect((await pushSettings(device)).enabled).toBe(false)
        expect(await subscriptions()).toEqual([])
        await removePushSubscription(device)
      })
      expect((await pushSettings(device)).enabled).toBe(true)
    }))
  it('restricts push endpoints and rejects malformed encryption keys', async () =>
    await asAccount(async () => {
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
      await expect(
        async () =>
          await savePushSubscription(
            { subscription: invalid, preview: false, alwaysNotify: false },
            'session',
          ),
      ).rejects.toThrow('Invalid browser')
    }))
  it('keeps public UnifiedPush endpoints separate from browser push and encrypts the same mail payload', async () =>
    await asAccount(async () => {
      const encrypted = { ...subscription(), endpoint: 'https://push.example.test/upPostroom' }
      expect(pushSubscriptionSchema.safeParse({ subscription: encrypted }).success).toBe(false)
      for (const endpoint of [
        'https://127.0.0.1/up',
        'https://[::1]/up',
        'http://push.example.test/up',
        'https://push.example.test:3000/up',
        'https://push.example.test/up#token',
      ]) {
        expect(
          pushSubscriptionSchema.safeParse({
            transport: 'unifiedpush',
            subscription: { ...encrypted, endpoint },
          }).success,
        ).toBe(false)
      }
      const saved = await savePushSubscription(
        { transport: 'unifiedpush', subscription: encrypted, replaceId: device },
        'push-session',
      )
      expect(saved).toMatchObject({ enabled: true, transport: 'unifiedpush' })
      expect((await pushSettings(device)).transport).toBe('web')
      const messageId = await add(12)
      await pending()
      const send = vi.fn(
        async (sub: webpush.PushSubscription, payload: string, options: webpush.RequestOptions) => ({
          sub,
          payload,
          request: webpush.generateRequestDetails(sub, payload, options),
        }),
      )
      await processNotifications(send)
      const push = await Promise.all(send.mock.results.map(result => result.value))
      const unified = push.find(row => row?.sub.endpoint === encrypted.endpoint)
      expect(unified?.request.headers).toMatchObject({
        'Content-Encoding': 'aes128gcm',
        'X-UnifiedPush': '1',
      })
      expect(Buffer.isBuffer(unified?.request.body)).toBe(true)
      expect(JSON.parse(unified?.payload || '{}')).toMatchObject({
        url: `/mail/${messageId}`,
        title: 'Postroom',
        body: 'New mail in your Inbox.',
      })
      await expect(
        other.run(() =>
          savePushSubscription({ transport: 'unifiedpush', subscription: encrypted }, 'other-session'),
        ),
      ).rejects.toThrow('another account')
    }))
  it('refuses FCM without credentials, replaces an Android route and removes an unregistered token', async () =>
    await asAccount(async () => {
      const token = 'device:synthetic-fcm-token'
      const input = { transport: 'fcm' as const, subscription: { token } }
      vi.stubEnv('POSTROOM_FCM_SERVICE_ACCOUNT_FILE', '')
      await expect(savePushSubscription(input, 'push-session')).rejects.toThrow('has not enabled Firebase')
      const directory = await mkdtemp(join(tmpdir(), 'postroom-fcm-'))
      try {
        const path = join(directory, 'synthetic.json')
        const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
        await writeFile(
          path,
          JSON.stringify({
            type: 'service_account',
            project_id: 'postroom-test',
            client_email: 'postroom@example.test',
            private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          }),
          { mode: 0o600 },
        )
        vi.stubEnv('POSTROOM_FCM_SERVICE_ACCOUNT_FILE', path)
        const unified = await savePushSubscription(
          {
            transport: 'unifiedpush',
            subscription: { ...subscription(), endpoint: 'https://push.example.test/old' },
          },
          'push-session',
        )
        const saved = await savePushSubscription({ ...input, replaceId: unified.id }, 'push-session')
        expect(saved).toMatchObject({ enabled: true, transport: 'fcm', fcmAvailable: true })
        expect((await pushSettings(unified.id)).enabled).toBe(false)
        await removePushSubscription(device)
        const messageId = await add(11)
        await pending()
        const web = vi.fn()
        const fcm = vi.fn().mockRejectedValue({ statusCode: 410 })
        await processNotifications(web, fcm)
        expect(web).not.toHaveBeenCalled()
        expect(fcm).toHaveBeenCalledWith(
          token,
          expect.objectContaining({ url: `/mail/${messageId}`, body: 'New mail in your Inbox.' }),
        )
        expect((await pushSettings(saved.id)).enabled).toBe(false)
      } finally {
        vi.unstubAllEnvs()
        await rm(directory, { force: true, recursive: true })
      }
    }))
  it('sends once with private previews by default, and retries transient failures durably', async () =>
    await asAccount(async () => {
      await add(11)
      await pending()
      const send = vi.fn().mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue({ statusCode: 201 })
      await processNotifications(send)
      expect(await db().prepare("SELECT state,attempts FROM work_items WHERE kind='notify'").get()).toEqual({
        state: 'retry',
        attempts: 1,
      })
      await pending()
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
      expect(await db().prepare("SELECT state FROM work_items WHERE kind='notify'").get()).toEqual({
        state: 'done',
      })
    }))
  it('drops expired subscriptions and does not send queued alerts after revoke or read', async () =>
    await asAccount(async () => {
      await add(11)
      await pending()
      const expired = vi.fn().mockRejectedValue({ statusCode: 410 })
      await processNotifications(expired)
      expect((await pushSettings(device)).enabled).toBe(false)
      const send = vi.fn().mockResolvedValue({})
      device = (
        await savePushSubscription(
          pushSubscriptionSchema.parse({ subscription: subscription('fresh') }),
          'session',
        )
      ).id
      const read = await add(12)
      await db()
        .prepare('UPDATE messages SET flags=? WHERE id=?')
        .run(JSON.stringify(['\\Seen']), read)
      await pending()
      await processNotifications(send)
      expect(send).not.toHaveBeenCalled()
      await add(13)
      await removePushSubscription(device)
      await pending()
      await processNotifications(send)
      expect(send).not.toHaveBeenCalled()
    }))
  it('suppresses foreground alerts per device but always sends an explicit test', async () =>
    await asAccount(async () => {
      await authDb()
        .prepare(
          'INSERT INTO sessions(token_hash,account_id,email,expires_at) VALUES(?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET account_id=excluded.account_id,email=excluded.email,expires_at=excluded.expires_at',
        )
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
      await socketOpen(peer)
      try {
        await socketMessage(peer, {
          text: () => JSON.stringify({ type: 'presence', subscriptionId: device, active: true }),
        })
        expect(await notificationDeviceActive(account.id, device)).toBe(true)
        expect(await notificationDeviceActive(other.id, device)).toBe(false)
        await add(11)
        await pending()
        const send = vi.fn().mockResolvedValue({})
        await processNotifications(send)
        expect(send).not.toHaveBeenCalled()
        await testPush(device, send)
        expect(send).toHaveBeenCalledTimes(1)
        await socketMessage(peer, {
          text: () => JSON.stringify({ type: 'presence', subscriptionId: device, active: false }),
        })
        await add(12)
        await pending()
        await processNotifications(send)
        expect(send).toHaveBeenCalledTimes(2)
      } finally {
        await socketClose(peer)
      }
    }))
})
