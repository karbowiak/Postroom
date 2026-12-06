import { db } from './db'
import { mailFolder } from './mail-preferences'
import type { MailActionChange, MailActionResult } from '../../shared/mail'
import { archiveRecoveryPlace, archiveRecoveryResult } from './mail-archive-recovery'

type RecoveryPayload = { bulkArchive?: boolean; folder?: string; messageIds: number[] }

async function recoveryDestination(kind: string, payload: RecoveryPayload) {
  if (kind === 'move' || payload.bulkArchive) return payload.folder
  if (kind === 'not-junk') return 'INBOX'
  if (kind === 'archive' || kind === 'trash' || kind === 'junk') return await mailFolder(kind)
}

// A MOVE can succeed even if its response is lost. Reconnect the cached ID to a
// byte-equivalent message at the expected destination before reindexing it.
export async function recoverMovedMail(
  path: string,
  mailboxId: number,
  uid: number,
  messageId: string | null,
  contentHash: string,
  flags: string[],
) {
  if (!messageId) return null
  const candidates = (await db()
    .prepare(
      `SELECT m.id,m.flags,b.path AS source,a.id AS action_id,a.kind,a.payload,a.changes,a.failures
 FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id CROSS JOIN mail_actions a
 WHERE (a.payload->'messageIds') @> jsonb_build_array(m.id) AND a.state IN ('running','uncertain')
   AND m.message_id=? AND m.content_hash=? AND b.path!=?
   AND (a.payload->>'bulkArchive' IS NULL OR (
     a.state='uncertain'
     AND b.mail_account_id=(a.payload->>'mailAccountId')::bigint
     AND b.mail_account_id=(SELECT mail_account_id FROM mailboxes WHERE id=?)
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.failures) f
       WHERE f->>'status'='uncertain' AND (f->>'id')::bigint=m.id)
   ))`,
    )
    .all(messageId, contentHash, path, mailboxId)) as {
    id: number
    flags: string
    source: string
    action_id: string
    kind: string
    payload: string
    changes: string
    failures: string
  }[]
  for (const row of candidates) {
    const payload = JSON.parse(row.payload) as RecoveryPayload
    let destination: string | undefined
    try {
      destination = await recoveryDestination(row.kind, payload)
    } catch {
      continue
    }
    if (destination !== path) continue
    await db()
      .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
      .run(mailboxId, uid, JSON.stringify(flags.sort()), row.id)
    const changes = JSON.parse(row.changes) as MailActionChange[]
    const newConfirmation = !changes.some(change => change.id === row.id)
    if (newConfirmation) {
      const before = { folder: row.source, flags: JSON.parse(row.flags) as string[] }
      const after = payload.bulkArchive
        ? await archiveRecoveryPlace(mailboxId, uid, path, before.flags)
        : { folder: path, flags }
      changes.push({
        id: row.id,
        before,
        after,
      })
    }
    const failures = (JSON.parse(row.failures) as MailActionResult['failures']).filter(f => f.id !== row.id)
    const result = archiveRecoveryResult(changes, failures, payload.messageIds, !!payload.bulkArchive)
    await db()
      .prepare(
        `UPDATE mail_actions SET changes=?,failures=?,state=?,error=?,finished_at=?,
        undone_by=CASE WHEN ?::boolean THEN NULL ELSE undone_by END WHERE id=?`,
      )
      .run(
        JSON.stringify(changes),
        JSON.stringify(failures),
        result.state,
        result.error,
        Date.now(),
        payload.bulkArchive === true && newConfirmation,
        row.action_id,
      )
    return row.id
  }
  return null
}
