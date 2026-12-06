import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Agent } from 'node:https'
import type { LookupFunction } from 'node:net'
import * as webpush from 'web-push'
import { createError } from 'h3'
import { authDb, currentAccount, forTaskAccounts } from './accounts'
import { db, withLease, safeError } from './db'
import { startPolling } from './polling'
import { claimWork, failWork, finishWork } from './work-items'
import {
  subscriptions,
  vapidDetails,
  validUnifiedPushEndpoint,
  type StoredPushSubscription,
} from './push-subscriptions'
import { notificationDeviceActive } from './live-socket'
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
  try {
    await deliver(
      sub,
      {
        id: 'test-' + randomUUID(),
        accountId: sub.account_id,
        title: 'Postroom',
        body: 'Notifications are working. New Inbox mail will appear here.',
        url: '/mail/inbox',
        expiresAt: Date.now() + 300000,
      },
      send,
      fcm,
    )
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
  const items = await claimWork('notify', 20)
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
                .get(row.message_id)) as {
                subject: string
                sender: string
                snippet: string
                flags: string
                path: string
              } | null)
            : null
          if (
            !sub ||
            !message ||
            row.expires_at <= Date.now() ||
            row.created_at < sub.created_at ||
            message.path.toLowerCase() !== 'inbox' ||
            JSON.parse(message.flags).some((flag: string) =>
              ['\\Seen', '\\Deleted', '\\Draft'].includes(flag),
            ) ||
            (!sub.always_notify && (await notificationDeviceActive(accountId, sub.id)))
          ) {
            // Read, moved, expired or seen on an active device: nothing to send.
            await finishWork([row], 'cancelled')
            return
          }
          try {
            await deliver(
              sub,
              {
                id: row.subject,
                accountId,
                title: sub.preview ? message.sender.slice(0, 120) || 'New mail' : 'Postroom',
                body: sub.preview
                  ? [message.subject, message.snippet].filter(Boolean).join('\n').slice(0, 320)
                  : 'New mail in your Inbox.',
                url: `/mail/${row.message_id}`,
                expiresAt: row.expires_at,
              },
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
export function startNotificationWorker() {
  if (stopPolling) return
  stopPolling = startPolling(
    () => forTaskAccounts(processNotifications),
    3000,
    error => console.error('[notifications]', safeError(error)),
  )
}
export async function stopNotificationWorker() {
  const stop = stopPolling
  stopPolling = undefined
  await stop?.()
}
