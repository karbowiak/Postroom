import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Agent } from 'node:https'
import type { LookupFunction } from 'node:net'
import * as webpush from 'web-push'
import { createError } from 'h3'
import { authDb, currentAccount, forTaskAccounts } from './accounts'
import { db, withLease, safeError, transaction } from './db'
import { startPolling } from './polling'
import { claimWork, enqueueWork, failWork, finishWork } from './work-items'
import { announceReadyArrivals } from './mail-arrivals'
import {
  arrivalHeld,
  arrivalHoldCutoff,
  heldArrivals,
  heldArrivalsCte,
  heldMailboxCounts,
  visibleMailboxUnread,
} from './mail-arrival-readiness'
import {
  subscriptions,
  vapidDetails,
  validUnifiedPushEndpoint,
  type StoredPushSubscription,
} from './push-subscriptions'
import { notificationDeviceActive } from './live-socket'
import { publishDesktopWake } from './live-notifications'
import { publicAddress } from './mail-render/external'
import { fcmSender } from './fcm-push'
type Payload = {
  id: string
  accountId: string
  title: string
  body: string
  url: string
  expiresAt: number
  deviceId?: string
}
type NotificationMessage = { subject: string; sender: string; snippet: string; flags: string; path: string }
type Arrival = { id: string; message_id: number; expires_at: number }
const testLifetime = 300_000
const desktopClaimLimit = 20
type DesktopDelivery = { work_id: number } & (
  ({ test: false } & Arrival & NotificationMessage) | ({ test: true } & Pick<Arrival, 'id' | 'expires_at'>)
)

function eligibleMessage(message: NotificationMessage) {
  return (
    message.path.toLowerCase() === 'inbox' &&
    !JSON.parse(message.flags).some((flag: string) => ['\\Seen', '\\Deleted', '\\Draft'].includes(flag))
  )
}

function mailPayload(sub: StoredPushSubscription, arrival: Arrival, message: NotificationMessage): Payload {
  return {
    id: arrival.id,
    accountId: sub.account_id,
    title: sub.preview ? message.sender.slice(0, 120) || 'New mail' : 'Postroom',
    body: sub.preview
      ? [message.subject, message.snippet].filter(Boolean).join('\n').slice(0, 320)
      : 'New mail in your Inbox.',
    url: `/mail/${arrival.message_id}`,
    expiresAt: arrival.expires_at,
  }
}
function testPayload(accountId: string, id: string, expiresAt: number): Payload {
  return {
    id,
    accountId,
    title: 'Postroom',
    body: 'Notifications are working. New Inbox mail will appear here.',
    url: '/mail/inbox',
    expiresAt,
  }
}
async function queueDesktopTest(subscriptionId: string, id: string) {
  await transaction(async () => {
    const now = Date.now()
    await enqueueWork('notify', [{ key: id, scope: 'desktop', subject: id, detail: subscriptionId, at: now }])
    await publishDesktopWake(subscriptionId, now)
  })
}
export type PushSender = (
  subscription: webpush.PushSubscription,
  payload: string,
  options: webpush.RequestOptions,
) => Promise<unknown>
type FcmSender = (token: string, payload: Payload) => Promise<unknown>
const sendFcm: FcmSender = async (token, payload) => (await fcmSender())(token, payload)
const lookupPublic: LookupFunction = (host, options, callback) => {
  void lookup(host, { all: true })
    .then(addresses => {
      if (!addresses.length || addresses.some(row => !publicAddress(row.address))) {
        throw createError({ statusCode: 400, message: 'UnifiedPush requires a public push service.' })
      }
      if (options.all) callback(null, addresses)
      else callback(null, addresses[0]!.address, addresses[0]!.family)
    })
    .catch(error => callback(error as NodeJS.ErrnoException, '', 0))
}
// Validate the addresses returned to the actual TLS connection. HTTPS requests do not follow redirects.
const unifiedPushAgent = new Agent({ lookup: lookupPublic })
let stopPolling: (() => Promise<void>) | undefined
async function options(expiresAt: number): Promise<webpush.RequestOptions> {
  const { subject, publicKey, privateKey } = await vapidDetails()
  return {
    vapidDetails: { subject, publicKey, privateKey },
    TTL: Math.max(0, Math.min(3600, Math.ceil((expiresAt - Date.now()) / 1000))),
    urgency: 'normal',
    timeout: 10000,
  }
}
async function sendPayload(sub: StoredPushSubscription, payload: Payload, send: PushSender, fcm: FcmSender) {
  if (sub.transport === 'fcm') {
    const subscription = JSON.parse(sub.subscription) as { token: string }
    await fcm(subscription.token, { ...payload, deviceId: sub.id })
    return
  }
  const subscription = JSON.parse(sub.subscription) as webpush.PushSubscription
  const deliveryOptions = await options(payload.expiresAt)
  if (sub.transport === 'unifiedpush') {
    if (!validUnifiedPushEndpoint(subscription.endpoint)) throw createError({ statusCode: 400 })
    // ntfy uses this header to deliver encrypted binary data directly to its distributor.
    Object.assign(deliveryOptions, { agent: unifiedPushAgent, headers: { 'X-UnifiedPush': '1' } })
    payload = { ...payload, deviceId: sub.id }
  }
  await send(subscription, JSON.stringify(payload), deliveryOptions)
}
async function deliver(sub: StoredPushSubscription, payload: Payload, send: PushSender, fcm: FcmSender) {
  await sendPayload(sub, payload, send, fcm)
  await recordDelivery(sub)
}
async function recordDelivery(sub: StoredPushSubscription) {
  await authDb()
    .prepare('UPDATE push_subscriptions SET last_delivered_at=?,last_error=NULL WHERE id=? AND account_id=?')
    .run(Date.now(), sub.id, sub.account_id)
}
function deliveryError(error: unknown) {
  const status =
    Number(
      (
        error as {
          statusCode?: number
        }
      )?.statusCode,
    ) || 0
  return {
    status,
    message: status ? `Push service returned HTTP ${status}.` : 'Push service could not be reached.',
  }
}
export async function testPush(id: string, send: PushSender = webpush.sendNotification, fcm = sendFcm) {
  const sub = (await subscriptions()).find(row => row.id === id)
  if (!sub) throw createError({ statusCode: 404, message: 'Enable notifications on this device first.' })
  const testId = 'test-' + randomUUID()
  if (sub.transport === 'desktop') {
    await queueDesktopTest(id, testId)
    return { ok: true }
  }
  try {
    await deliver(sub, testPayload(sub.account_id, testId, Date.now() + testLifetime), send, fcm)
    return { ok: true }
  } catch (error) {
    const result = deliveryError(error)
    if ([404, 410].includes(result.status)) {
      await authDb()
        .prepare('DELETE FROM push_subscriptions WHERE id=? AND account_id=?')
        .run(id, sub.account_id)
      throw createError({
        statusCode: 410,
        message: 'This notification subscription expired. Disable and enable notifications again.',
      })
    }
    await authDb()
      .prepare('UPDATE push_subscriptions SET last_error=? WHERE id=? AND account_id=?')
      .run(result.message, id, sub.account_id)
    throw createError({ statusCode: 502, message: result.message + ' Try the test again.' })
  }
}
/** Claims due deliveries with their arrival: the message and how long the alert stays relevant. */
async function claimDeliveries() {
  const items = await claimWork('notify', 20, '', {
    sql: `subject NOT IN (SELECT arrival_id FROM (${heldArrivals}) held)`,
    params: [arrivalHoldCutoff()],
  })
  if (!items.length) return []
  const arrivals = await db()
    .prepare(
      `SELECT id,message_id,created_at,expires_at FROM mail_arrivals WHERE id IN (${items.map(() => '?').join(',')})`,
    )
    .all<{ id: string; message_id: number | null; created_at: number; expires_at: number }>(
      ...items.map(item => item.subject),
    )
  const byId = new Map(arrivals.map(arrival => [arrival.id, arrival]))
  return items.map(item => {
    const arrival = byId.get(item.subject)
    return {
      ...item,
      message_id: arrival?.message_id ?? null,
      created_at: arrival?.created_at ?? 0,
      expires_at: arrival?.expires_at ?? 0,
    }
  })
}
export async function processNotifications(send: PushSender = webpush.sendNotification, fcm = sendFcm) {
  return await withLease('notifications:send', async () => {
    const accountId = (await currentAccount())!.id
    const rows = await claimDeliveries()
    const devices = new Map((await subscriptions()).map(row => [row.id, row]))
    for (let offset = 0; offset < rows.length; offset += 4) {
      await Promise.all(
        rows.slice(offset, offset + 4).map(async row => {
          const sub = devices.get(row.detail)
          const message = row.message_id
            ? ((await db()
                .prepare(
                  `SELECT m.subject,m.sender,m.snippet,m.flags,b.path
          FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?`,
                )
                .get(row.message_id)) as NotificationMessage | null)
            : null
          if (
            !sub ||
            !row.message_id ||
            !message ||
            row.expires_at <= Date.now() ||
            row.created_at < sub.created_at ||
            !eligibleMessage(message) ||
            (!sub.always_notify && (await notificationDeviceActive(accountId, sub.id)))
          ) {
            // Read, moved, expired or seen on an active device: nothing to send.
            await finishWork([row], 'cancelled')
            return
          }
          try {
            await deliver(
              sub,
              mailPayload(sub, { ...row, id: row.subject, message_id: row.message_id }, message),
              send,
              fcm,
            )
            await finishWork([row])
          } catch (error) {
            const { status, message: detail } = deliveryError(error)
            if ([404, 410].includes(status)) {
              await authDb()
                .prepare('DELETE FROM push_subscriptions WHERE id=? AND account_id=?')
                .run(sub.id, accountId)
            } else {
              await authDb()
                .prepare('UPDATE push_subscriptions SET last_error=? WHERE id=? AND account_id=?')
                .run(detail, sub.id, accountId)
            }
            // Only network and server errors are worth retrying; the push service refused the rest.
            await failWork([row], detail, !!status && status !== 429 && status < 500)
          }
        }),
      )
    }
    return { processed: rows.length }
  })
}

function desktopPayload(
  sub: StoredPushSubscription,
  row: DesktopDelivery,
  active: boolean,
): (Payload & { test?: true }) | undefined {
  if (row.test) return { ...testPayload(sub.account_id, row.id, row.expires_at), test: true }
  if ((sub.always_notify || !active) && eligibleMessage(row)) return mailPayload(sub, row, row)
}

export async function claimDesktopNotifications(id: string, sessionHash: string, active: boolean) {
  const sub = (await subscriptions()).find(row => row.id === id && row.transport === 'desktop')
  if (!sub || sub.session_hash !== sessionHash) {
    throw createError({ statusCode: 404, message: 'Enable notifications on this device first.' })
  }
  const now = Date.now()
  const { notifications, hasMore } = await transaction(async () => {
    const due = await db()
      .prepare(
        `SELECT w.id AS work_id,COALESCE(a.id,w.subject) AS id,a.message_id,
          COALESCE(a.expires_at,w.created_at+?) AS expires_at,
          m.subject,m.sender,m.snippet,m.flags,b.path,(w.subject LIKE 'test-%') AS test
        FROM work_items w LEFT JOIN mail_arrivals a ON a.account_id=w.account_id AND a.id=w.subject
        LEFT JOIN messages m ON m.account_id=a.account_id AND m.id=a.message_id
        LEFT JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
        WHERE w.kind='notify' AND w.scope='desktop' AND w.detail=? AND w.state='queued'
          AND w.available_at<=? AND (
            (w.subject LIKE 'test-%' AND w.created_at>? AND w.created_at>=?) OR
            (b.id IS NOT NULL AND a.expires_at>? AND a.created_at>=? AND NOT (${arrivalHeld}))
          )
        ORDER BY w.available_at,w.id LIMIT ? FOR UPDATE OF w SKIP LOCKED`,
      )
      .all<DesktopDelivery>(
        testLifetime,
        id,
        now,
        now - testLifetime,
        sub.created_at,
        now,
        sub.created_at,
        arrivalHoldCutoff(now),
        desktopClaimLimit,
      )
    const notifications = []
    for (const row of due) {
      const payload = desktopPayload(sub, row, active)
      await db()
        .prepare('UPDATE work_items SET state=?,completed_at=?,updated_at=? WHERE id=?')
        .run(payload ? 'done' : 'cancelled', now, now, row.work_id)
      if (payload) notifications.push(payload)
    }
    return { notifications, hasMore: due.length === desktopClaimLimit }
  })
  if (notifications.length) await recordDelivery(sub)
  const inbox = await db()
    .prepare(
      `WITH ${heldArrivalsCte}
       SELECT COALESCE(SUM(${visibleMailboxUnread}),0)::integer AS unread
       FROM mailboxes b ${heldMailboxCounts} WHERE LOWER(b.path)='inbox'`,
    )
    .get<{ unread: number }>(arrivalHoldCutoff())
  return { notifications, unread: inbox?.unread || 0, ...(hasMore && { hasMore }) }
}
export function startNotificationWorker() {
  if (stopPolling) return
  // Keep the live release of mail independent of slow push transports.
  const stopAnnouncements = startPolling(
    () => forTaskAccounts(announceReadyArrivals),
    3000,
    error => console.error('[mail arrivals]', safeError(error)),
  )
  const stopDeliveries = startPolling(
    () => forTaskAccounts(processNotifications),
    3000,
    error => console.error('[notifications]', safeError(error)),
  )
  stopPolling = async () => {
    await Promise.all([stopAnnouncements(), stopDeliveries()])
  }
}
export async function stopNotificationWorker() {
  const stop = stopPolling
  stopPolling = undefined
  await stop?.()
}
