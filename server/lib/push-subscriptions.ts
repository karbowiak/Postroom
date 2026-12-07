import * as webpush from 'web-push'
import { createError } from 'h3'
import { z } from 'zod'
import { authDb, currentAccount } from './accounts'
import { config, publicUrl } from './config'
import { hash } from './db'
import { externalURL } from './mail-render/external'
import { fcmConfigured, fcmSender } from './fcm-push'
import { describeUserAgent } from '../../shared/user-agent'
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
export function validUnifiedPushEndpoint(value: string) {
  try {
    return externalURL(value).protocol === 'https:' && !new URL(value).hash
  } catch {
    return false
  }
}
const webPushKeys = z
  .object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  })
  .strict()
const encryptedSubscription = z
  .object({
    endpoint: z.string().max(2048),
    expirationTime: z.number().nullable().optional(),
    keys: webPushKeys,
  })
  .strict()
const preferences = {
  preview: z.boolean().default(false),
  alwaysNotify: z.boolean().default(false),
}
const nativePreferences = {
  ...preferences,
  replaceId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
}
const browserSubscription = z
  .object({
    transport: z.literal('web').default('web'),
    subscription: encryptedSubscription.extend({
      endpoint: encryptedSubscription.shape.endpoint.refine(
        validPushEndpoint,
        'Unsupported browser push endpoint.',
      ),
    }),
    ...preferences,
  })
  .strict()
const unifiedPushSubscription = z
  .object({
    transport: z.literal('unifiedpush'),
    subscription: encryptedSubscription.extend({
      endpoint: encryptedSubscription.shape.endpoint.refine(
        validUnifiedPushEndpoint,
        'Use a public HTTPS UnifiedPush endpoint.',
      ),
    }),
    ...nativePreferences,
  })
  .strict()
const fcmSubscription = z
  .object({
    transport: z.literal('fcm'),
    subscription: z
      .object({
        token: z
          .string()
          .min(20)
          .max(4096)
          .regex(/^[A-Za-z0-9_:-]+$/),
      })
      .strict(),
    ...nativePreferences,
  })
  .strict()
const desktopSubscription = z
  .object({
    transport: z.literal('desktop'),
    subscription: z.object({ installation: z.uuid() }).strict(),
    ...preferences,
  })
  .strict()
export const pushSubscriptionSchema = z.discriminatedUnion('transport', [
  browserSubscription,
  unifiedPushSubscription,
  fcmSubscription,
  desktopSubscription,
])
export const subscriptionIdSchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export type StoredPushSubscription = {
  id: string
  account_id: string
  session_hash: string
  subscription: string
  transport?: z.infer<typeof pushSubscriptionSchema>['transport']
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
    fcmAvailable: fcmConfigured(),
    transport: row ? row.transport || 'web' : null,
    enabled: !!row,
    preview: !!row?.preview,
    alwaysNotify: !!row?.always_notify,
    lastDeliveredAt: row?.last_delivered_at || null,
    error: row?.last_error || null,
  }
}
async function validateSubscription(value: z.infer<typeof pushSubscriptionSchema>, accountId: string) {
  if (value.transport === 'desktop') return hash(`desktop:${accountId}:${value.subscription.installation}`)
  if (value.transport === 'fcm') {
    await fcmSender()
    return hash(`fcm:${value.subscription.token}`)
  }
  try {
    webpush.generateRequestDetails(value.subscription, 'validate')
  } catch {
    throw createError({
      statusCode: 400,
      message:
        value.transport === 'web'
          ? 'Invalid browser push subscription.'
          : 'Invalid UnifiedPush subscription.',
    })
  }
  return hash(
    value.transport === 'web' ? value.subscription.endpoint : `unifiedpush:${value.subscription.endpoint}`,
  )
}
export async function savePushSubscription(
  input: z.input<typeof pushSubscriptionSchema>,
  sessionHash: string,
) {
  const value = pushSubscriptionSchema.parse(input)
  const account = await accountId()
  const id = await validateSubscription(value, account)
  const sql = authDb()
  await sql
    .transaction(async () => {
      await sql.prepare('SELECT id FROM accounts WHERE id=? FOR UPDATE').get(account)
      if ('replaceId' in value && value.replaceId && value.replaceId !== id) {
        await sql
          .prepare(
            "DELETE FROM push_subscriptions WHERE id=? AND account_id=? AND transport IN ('unifiedpush','fcm')",
          )
          .run(value.replaceId, account)
      }
      const devices = await subscriptions()
      if (!devices.some(row => row.id === id) && devices.length >= 20) {
        throw createError({ statusCode: 409, message: 'This account already has 20 notification devices.' })
      }
      const now = Date.now()
      const saved = await sql
        .prepare(
          `INSERT INTO push_subscriptions AS device
    (id,account_id,session_hash,subscription,preview,always_notify,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET session_hash=excluded.session_hash,subscription=excluded.subscription,
      preview=excluded.preview,always_notify=excluded.always_notify,updated_at=excluded.updated_at,last_error=NULL
    WHERE device.account_id=excluded.account_id RETURNING id`,
        )
        .get(
          id,
          account,
          sessionHash,
          JSON.stringify(value.subscription),
          +value.preview,
          +value.alwaysNotify,
          now,
          now,
        )
      if (!saved) {
        throw createError({
          statusCode: 409,
          message: 'Notifications on this device belong to another account. Disable them there first.',
        })
      }
      if (value.transport !== 'web') {
        await sql
          .prepare('UPDATE push_subscriptions SET transport=? WHERE id=? AND account_id=?')
          .run(value.transport, id, account)
      }
    })
    .immediate()
  return { id, ...(await pushSettings(id)) }
}
export async function removePushSubscription(id: string) {
  await authDb()
    .prepare('DELETE FROM push_subscriptions WHERE id=? AND account_id=?')
    .run(id, await accountId())
  return { ok: true }
}
type PushRoute = NonNullable<StoredPushSubscription['transport']>
const routeLabels: Record<PushRoute, string> = {
  web: 'Web Push',
  unifiedpush: 'UnifiedPush',
  fcm: 'Firebase Cloud Messaging',
  desktop: 'Postroom desktop',
}
/** Names the distributor of a well-known UnifiedPush host. Other hosts stay unnamed, so no address leaves. */
function distributor(subscription: string) {
  try {
    const { hostname } = new URL((JSON.parse(subscription) as { endpoint: string }).endpoint)
    return hostname === 'ntfy.sh' || hostname.endsWith('.ntfy.sh') ? 'ntfy' : null
  } catch {
    return null
  }
}
function deviceName(route: PushRoute, userAgent: string) {
  const agent = describeUserAgent(userAgent)
  if (route === 'desktop') return agent.system ? `Postroom desktop on ${agent.system}` : 'Postroom desktop'
  if (route !== 'web') return 'Android phone'
  return userAgent ? agent.label : 'Browser'
}
/**
 * The current user's notification devices for the settings list. Names come from the signed-in
 * session's browser; endpoints, tokens and keys stay on the server.
 */
export async function notificationDevices(currentSession?: string) {
  const rows = await authDb()
    .prepare(
      `SELECT p.id,p.session_hash,p.subscription,p.transport,p.preview,p.always_notify,
        p.created_at,p.last_delivered_at,p.last_error,coalesce(s.user_agent,'') AS user_agent
      FROM push_subscriptions p LEFT JOIN sessions s ON s.token_hash=p.session_hash
      WHERE p.account_id=? ORDER BY coalesce(p.last_delivered_at,p.created_at) DESC,p.id`,
    )
    .all<StoredPushSubscription & { user_agent: string }>(await accountId())
  const devices = rows.map(row => {
    const route = row.transport || 'web'
    const named = route === 'unifiedpush' ? distributor(row.subscription) : null
    return {
      id: row.id,
      name: deviceName(route, row.user_agent),
      kind:
        route === 'web'
          ? ('browser' as const)
          : route === 'desktop'
            ? ('desktop' as const)
            : ('android' as const),
      route,
      routeLabel: named ? `${routeLabels[route]} · ${named}` : routeLabels[route],
      current: !!currentSession && row.session_hash === currentSession,
      preview: !!row.preview,
      alwaysNotify: !!row.always_notify,
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_delivered_at === null ? null : Number(row.last_delivered_at),
      error: row.last_error,
    }
  })
  return devices.sort((a, b) => +b.current - +a.current)
}
