import * as webpush from 'web-push'
import { createError } from 'h3'
import { z } from 'zod'
import { authDb, currentAccount } from './accounts'
import { config, publicUrl } from './config'
import { hash } from './db'
// These endpoints are supplied by browsers. Restrict destinations so an authenticated
// subscription request cannot turn notification delivery into arbitrary server requests.
export function validPushEndpoint(value: string) {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (!url.port || url.port === '443') &&
      (url.hostname === 'fcm.googleapis.com' ||
        ['push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'].some(
          host => url.hostname === host || url.hostname.endsWith('.' + host),
        ))
    )
  } catch {
    return false
  }
}
export const pushSubscriptionSchema = z
  .object({
    subscription: z
      .object({
        endpoint: z.string().max(2048).refine(validPushEndpoint, 'Unsupported browser push endpoint.'),
        expirationTime: z.number().nullable().optional(),
        keys: z
          .object({
            p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
            auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
          })
          .strict(),
      })
      .strict(),
    preview: z.boolean().default(false),
    alwaysNotify: z.boolean().default(false),
  })
  .strict()
export const subscriptionIdSchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export type StoredPushSubscription = {
  id: string
  account_id: string
  session_hash: string
  subscription: string
  preview: number
  always_notify: number
  last_error: string | null
  last_delivered_at: number | null
  created_at: number
}
async function accountId() {
  const account = await currentAccount()
  if (!account) throw createError({ statusCode: 401, message: 'Sign in to continue.' })
  return account.id
}
export async function vapidDetails() {
  const sql = authDb()
  let row = (await sql.prepare("SELECT value FROM instance_settings WHERE key='web_push.vapid'").get()) as {
    value: string
  } | null
  if (!row) {
    // INSERT OR IGNORE also makes concurrent first requests retain the same key pair.
    await sql
      .prepare("INSERT INTO instance_settings VALUES('web_push.vapid',?) ON CONFLICT DO NOTHING")
      .run(JSON.stringify(webpush.generateVAPIDKeys()))
    row = (await sql.prepare("SELECT value FROM instance_settings WHERE key='web_push.vapid'").get()) as {
      value: string
    }
  }
  const keys = JSON.parse(row.value) as {
    publicKey: string
    privateKey: string
  }
  return {
    ...keys,
    subject:
      config.WEB_PUSH_SUBJECT ||
      (publicUrl.startsWith('https:') ? publicUrl : `mailto:${(await currentAccount())!.email}`),
  }
}
export async function subscriptions() {
  return (await authDb()
    .prepare('SELECT * FROM push_subscriptions WHERE account_id=?')
    .all(await accountId())) as StoredPushSubscription[]
}
export async function pushSettings(id?: string) {
  const row = id ? (await subscriptions()).find(row => row.id === id) : undefined
  return {
    publicKey: (await vapidDetails()).publicKey,
    enabled: !!row,
    preview: !!row?.preview,
    alwaysNotify: !!row?.always_notify,
    lastDeliveredAt: row?.last_delivered_at || null,
    error: row?.last_error || null,
  }
}
export async function savePushSubscription(
  input: z.infer<typeof pushSubscriptionSchema>,
  sessionHash: string,
) {
  const value = pushSubscriptionSchema.parse(input)
  // Validate the P-256 point as well as its encoded length before retaining it.
  try {
    webpush.generateRequestDetails(value.subscription, 'validate')
  } catch {
    throw createError({ statusCode: 400, message: 'Invalid browser push subscription.' })
  }
  const id = hash(value.subscription.endpoint)
  const existing = (await authDb()
    .prepare('SELECT account_id FROM push_subscriptions WHERE id=?')
    .get(id)) as {
    account_id: string
  } | null
  if (existing && existing.account_id !== (await accountId())) {
    throw createError({
      statusCode: 409,
      message: 'Notifications in this browser belong to another account. Disable them there first.',
    })
  }
  if (!existing && (await subscriptions()).length >= 20) {
    throw createError({ statusCode: 409, message: 'This account already has 20 notification devices.' })
  }
  await authDb()
    .prepare(
      `INSERT INTO push_subscriptions
    (id,account_id,session_hash,subscription,preview,always_notify,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET session_hash=excluded.session_hash,subscription=excluded.subscription,
      preview=excluded.preview,always_notify=excluded.always_notify,updated_at=excluded.updated_at,last_error=NULL`,
    )
    .run(
      id,
      await accountId(),
      sessionHash,
      JSON.stringify(value.subscription),
      +value.preview,
      +value.alwaysNotify,
      Date.now(),
      Date.now(),
    )
  return { id, ...(await pushSettings(id)) }
}
export async function removePushSubscription(id: string) {
  await authDb()
    .prepare('DELETE FROM push_subscriptions WHERE id=? AND account_id=?')
    .run(id, await accountId())
  return { ok: true }
}
