import { db } from './db'
import type { MailActionChange, MailActionResult } from '../../shared/mail'

export async function archiveRecoveryPlace(mailboxId: number, uid: number, folder: string, flags: string[]) {
  const box = await db()
    .prepare('SELECT mail_account_id,uid_validity FROM mailboxes WHERE id=?')
    .one<{ mail_account_id: number; uid_validity: string }>(mailboxId)
  return { folder, flags, mailboxId, uid, uidValidity: box.uid_validity, mailAccountId: box.mail_account_id }
}

export function archiveRecoveryResult(
  changes: MailActionChange[],
  failures: MailActionResult['failures'],
  ids: number[],
  bulk: boolean,
) {
  const done = ids.every(id => changes.some(change => change.id === id))
  if (done) return { state: 'done', error: null }
  if (!bulk || failures.some(failure => failure.status === 'uncertain')) {
    return { state: 'uncertain', error: 'Some move results still need reconciliation.' }
  }
  return { state: 'partial', error: failures[0]?.error ?? null }
}
