import { db, hash, transaction } from './db'
import { enqueueWork } from './work-items'
import { currentAccount } from './accounts'
import { subscriptions } from './push-subscriptions'
import { publishEvent } from './events'
import { publishDesktopWake } from './live-notifications'
import { accountJobKey, enqueue } from './job-queue'
import { arrivalHeld, arrivalHoldCutoff, MAIL_ARRIVAL_GRACE_MS } from './mail-arrival-readiness'

export async function queueArrivalClassification() {
  const accountId = (await currentAccount())!.id
  const name = 'ai:classify'
  return await enqueue(name, { accountId, singletonKey: accountJobKey(name, accountId), priority: 15 })
}

export async function arrivalClassificationsDue() {
  return !!(await db()
    .prepare(
      `SELECT 1 FROM mail_arrivals a JOIN messages m ON m.account_id=a.account_id AND m.id=a.message_id
      JOIN work_items c ON c.account_id=m.account_id AND c.subject=m.identity
      WHERE a.account_id=(SELECT app.current_account()) AND a.created_at>?
        AND c.kind='classify' AND c.state='queued' AND c.available_at=0 LIMIT 1`,
    )
    .get(arrivalHoldCutoff()))
}

let announcementSchemaReady = false
async function canRecordAnnouncements() {
  // The dev server can reload code before it restarts to run pending migrations.
  announcementSchemaReady ||= !!(await db()
    .prepare("SELECT 1 WHERE to_regclass('app.mail_arrivals_unannounced') IS NOT NULL")
    .get())
  return announcementSchemaReady
}

/** Publishes each ready arrival once, in the same transaction that marks it announced. */
export async function announceReadyArrivals(scope?: { arrivalId: string } | { identity: string }) {
  if (!(await canRecordAnnouncements())) return
  const now = Date.now()
  return await transaction(async () => {
    const filter = scope && ('arrivalId' in scope ? 'AND a.id=?' : 'AND m.identity=?')
    const arrivals = await db()
      .prepare(
        `UPDATE mail_arrivals a SET announced_at=?
        FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
        WHERE a.account_id=(SELECT app.current_account()) AND a.announced_at IS NULL
          AND m.account_id=a.account_id AND m.id=a.message_id ${filter ?? ''}
          AND (lower(b.path)<>'inbox' OR NOT (${arrivalHeld}))
        RETURNING a.id,a.message_id,a.expires_at,b.path`,
      )
      .all<{ id: string; message_id: number; expires_at: number; path: string }>(
        now,
        ...(scope ? Object.values(scope) : []),
        arrivalHoldCutoff(now),
      )
    for (const arrival of arrivals) {
      await publishEvent('mail', {
        kind: 'arrived',
        folder: arrival.path,
        ids: [arrival.message_id],
        notificationId: arrival.id,
      })
      if (arrival.path.toLowerCase() !== 'inbox' || arrival.expires_at <= now) continue
      const desktop = await db()
        .prepare(
          `SELECT detail,available_at FROM work_items
           WHERE account_id=(SELECT app.current_account()) AND kind='notify' AND scope='desktop'
             AND state='queued' AND subject=?`,
        )
        .all<{ detail: string; available_at: number }>(arrival.id)
      for (const item of desktop) await publishDesktopWake(item.detail, item.available_at)
    }
  })
}
export async function arrivalBaseline(mailboxId: number, validity: string, uids: number[]) {
  const row = (await db()
    .prepare('SELECT uid_validity,last_uid FROM mail_arrival_baselines WHERE mailbox_id=?')
    .get(mailboxId)) as {
    uid_validity: string
    last_uid: number
  } | null
  const maximum = uids.reduce((max, uid) => Math.max(max, uid), 0)
  if (row?.uid_validity === validity) return row.last_uid
  // Capture the complete remote snapshot BEFORE a descending/partial backfill.
  // An empty Inbox is a valid baseline too. UIDVALIDITY changes reset silently.
  await db()
    .prepare(
      `INSERT INTO mail_arrival_baselines(mailbox_id,uid_validity,last_uid) VALUES(?,?,?) ON CONFLICT(account_id,mailbox_id)
    DO UPDATE SET uid_validity=excluded.uid_validity,last_uid=excluded.last_uid`,
    )
    .run(mailboxId, validity, maximum)
  return maximum
}
export async function advanceArrivalBaseline(mailboxId: number, validity: string, uids: number[]) {
  await db()
    .prepare(
      'UPDATE mail_arrival_baselines SET last_uid=GREATEST(last_uid,?) WHERE mailbox_id=? AND uid_validity=?',
    )
    .run(
      uids.reduce((max, uid) => Math.max(max, uid), 0),
      mailboxId,
      validity,
    )
}
// Called inside the same transaction that indexes the message. A failed sync
// can retry without losing the arrival or enqueueing another notification.
export async function observeMailArrival(input: {
  mailboxId: number
  folder: string
  validity: string
  uid: number
  baseline: number
  id: number
  messageId: string | null
  contentHash: string
  flags: string[]
  recovered: boolean
}) {
  const identity = input.messageId?.trim() || 'hash:' + input.contentHash
  const first = (
    await db()
      .prepare(
        'INSERT INTO mail_notification_seen(identity,first_seen_at) VALUES(?,?) ON CONFLICT DO NOTHING',
      )
      .run(identity, Date.now())
  ).changes
  if (
    !first ||
    input.recovered ||
    input.folder.toLowerCase() !== 'inbox' ||
    input.uid <= input.baseline ||
    input.flags.includes('\\Seen') ||
    input.flags.includes('\\Deleted') ||
    input.flags.includes('\\Draft')
  ) {
    return
  }
  const id = hash(`${(await currentAccount())!.id}:${input.mailboxId}:${input.validity}:${input.uid}`)
  const now = Date.now()
  await db()
    .prepare(
      'INSERT INTO mail_arrivals(id,message_id,created_at,expires_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
    )
    .run(id, input.id, now, now + 3600000)
  // One delivery per device, a moment later so a quick read in another client can still cancel it.
  await enqueueWork(
    'notify',
    (await subscriptions()).map(sub => ({
      key: `${id}:${sub.id}`,
      scope: sub.transport === 'desktop' ? 'desktop' : '',
      subject: id,
      detail: sub.id,
      at: now + MAIL_ARRIVAL_GRACE_MS,
    })),
  )
  // A queued arrival goes before archive work. A retry keeps its normal backoff.
  const promoted = await db()
    .prepare(
      `UPDATE work_items SET available_at=0 WHERE kind='classify' AND state='queued' AND available_at>0
      AND subject=(SELECT identity FROM messages WHERE id=?)`,
    )
    .run(input.id)
  if (promoted.changes) await queueArrivalClassification()
  await announceReadyArrivals({ arrivalId: id })
}
