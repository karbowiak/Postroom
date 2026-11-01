import { db } from './db'
import { mailFolder } from './mail-preferences'
import type { MailActionChange } from '../../shared/mail'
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
 WHERE (a.payload->'messageIds') @> jsonb_build_array(m.id) AND a.state IN ('running','uncertain') AND m.message_id=? AND m.content_hash=? AND b.path!=?`,
    )
    .all(messageId, contentHash, path)) as {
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
    let destination: string | undefined
    try {
      destination =
        row.kind === 'move'
          ? JSON.parse(row.payload).folder
          : row.kind === 'not-junk'
            ? 'INBOX'
            : ['archive', 'trash', 'junk'].includes(row.kind)
              ? await mailFolder(row.kind as 'archive' | 'trash' | 'junk')
              : undefined
    } catch {
      continue
    }
    if (destination !== path) continue
    await db()
      .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
      .run(mailboxId, uid, JSON.stringify(flags.sort()), row.id)
    const changes = JSON.parse(row.changes) as MailActionChange[]
    if (!changes.some(c => c.id === row.id)) {
      changes.push({
        id: row.id,
        before: { folder: row.source, flags: JSON.parse(row.flags) },
        after: { folder: path, flags },
      })
    }
    const failures = (
      JSON.parse(row.failures) as {
        id: number
      }[]
    ).filter(f => f.id !== row.id)
    const done = JSON.parse(row.payload).messageIds.every((id: number) => changes.some(c => c.id === id))
    await db()
      .prepare('UPDATE mail_actions SET changes=?,failures=?,state=?,error=?,finished_at=? WHERE id=?')
      .run(
        JSON.stringify(changes),
        JSON.stringify(failures),
        done ? 'done' : 'uncertain',
        done ? null : 'Some move results still need reconciliation.',
        Date.now(),
        row.action_id,
      )
    return row.id
  }
  return null
}
