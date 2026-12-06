import { db, hash } from './db'
import { enqueueWork } from './work-items'
import { currentAccount } from './accounts'
import { subscriptions } from './push-subscriptions'
import { publishEvent } from './events'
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
      at: now + 1500,
    })),
  )
  await publishEvent('mail', { kind: 'arrived', folder: input.folder, ids: [input.id], notificationId: id })
}
