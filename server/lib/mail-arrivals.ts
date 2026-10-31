import { db, hash } from './db'
import { currentAccount } from './accounts'
import { subscriptions } from './push-subscriptions'
import { publishEvent } from './events'

export function arrivalBaseline(mailboxId: number, validity: string, uids: number[]) {
  const row = db()
    .prepare('SELECT uid_validity,last_uid FROM mail_arrival_baselines WHERE mailbox_id=?')
    .get(mailboxId) as { uid_validity: string; last_uid: number } | null
  const maximum = uids.reduce((max, uid) => Math.max(max, uid), 0)
  if (row?.uid_validity === validity) return row.last_uid
  // Capture the complete remote snapshot BEFORE a descending/partial backfill.
  // An empty Inbox is a valid baseline too. UIDVALIDITY changes reset silently.
  db()
    .prepare(
      `INSERT INTO mail_arrival_baselines VALUES(?,?,?) ON CONFLICT(mailbox_id)
    DO UPDATE SET uid_validity=excluded.uid_validity,last_uid=excluded.last_uid`,
    )
    .run(mailboxId, validity, maximum)
  return maximum
}
export function advanceArrivalBaseline(mailboxId: number, validity: string, uids: number[]) {
  db()
    .prepare(
      'UPDATE mail_arrival_baselines SET last_uid=MAX(last_uid,?) WHERE mailbox_id=? AND uid_validity=?',
    )
    .run(
      uids.reduce((max, uid) => Math.max(max, uid), 0),
      mailboxId,
      validity,
    )
}
// Called inside the same transaction that indexes the message. A failed sync
// can retry without losing the arrival or enqueueing another notification.
export function observeMailArrival(input: {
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
  const first = db()
    .prepare('INSERT OR IGNORE INTO mail_notification_seen VALUES(?,?)')
    .run(identity, Date.now()).changes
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
  const id = hash(`${currentAccount()!.id}:INBOX:${input.validity}:${input.uid}`)
  const now = Date.now()
  db()
    .prepare('INSERT OR IGNORE INTO mail_arrivals VALUES(?,?,?,?)')
    .run(id, input.id, now, now + 3600_000)
  for (const sub of subscriptions()) {
    db()
      .prepare('INSERT OR IGNORE INTO push_deliveries(arrival_id,subscription_id,available_at) VALUES(?,?,?)')
      .run(id, sub.id, now + 1500)
  }
  publishEvent('mail', { kind: 'arrived', folder: input.folder, ids: [input.id], notificationId: id })
}
