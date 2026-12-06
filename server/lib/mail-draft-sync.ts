import { createError } from 'h3'
import { db, safeError } from './db'
import { getMailAccount, mailboxScope } from './mail-accounts'
import { mailFolder } from './mail-preferences'
import { imapClient, syncMailbox } from './mail'
import { folderLease } from './mail-actions'
import { publishEvent } from './events'
import { type DraftRow, inDraftScope, getDraft, withDraftClaim, requireEditable } from './mail-compose'
import { buildDraftMail } from './mail-mime'

export async function syncDraft(id: string) {
  return await withDraftClaim(id, row => inDraftScope(id, () => syncDraftInScope(id, row)))
}
async function syncDraftInScope(id: string, row: DraftRow) {
  if (row.state !== 'draft' || (!row.remote_uid && row.remote_revision >= row.revision)) {
    return await getDraft(id)
  }
  const folder = await mailFolder('drafts')
  const raw = await buildDraftMail(id, true)
  const client = await imapClient()
  try {
    await client.connect()
    await folderLease([folder], async () => {
      const lock = await client.getMailboxLock(folder, { readOnly: false })
      try {
        if (!client.capabilities.has('UIDPLUS') && !client.capabilities.has('IMAP4rev2')) {
          throw new Error('Safe draft replacement needs UIDPLUS.')
        }
        const previous =
          (await client.search({ header: { 'message-id': row.message_id } }, { uid: true })) || []
        const appended = await client.append(folder, raw, ['\\Draft', '\\Seen'])
        if (!appended || !appended.uid || !appended.uidValidity) {
          throw new Error('Draft upload result is uncertain. Save again to reconcile it.')
        }
        await db()
          .prepare(
            'UPDATE mail_drafts SET remote_uid=?,remote_validity=?,remote_folder=?,remote_revision=?,error=NULL WHERE id=?',
          )
          .run(appended.uid, appended.uidValidity.toString(), folder, row.revision, id)
        if (previous.length) await client.messageDelete(previous, { uid: true })
      } finally {
        lock.release()
      }
    })
    await syncMailbox(client, folder)
    await publishEvent('mail', { kind: 'draft-uploaded', folder })
    return await getDraft(id)
  } catch (error) {
    await db().prepare('UPDATE mail_drafts SET error=? WHERE id=?').run(safeError(error), id)
    throw error
  } finally {
    await client.logout().catch(() => client.close())
  }
}
/** Removes a draft's saved copy from the Drafts folder of the account it is scoped to. */
async function deleteRemoteDraft(row: DraftRow) {
  if (!row.remote_uid || !row.remote_folder) return
  const client = await imapClient()
  try {
    await client.connect()
    await folderLease([row.remote_folder], async () => {
      const lock = await client.getMailboxLock(row.remote_folder!, { readOnly: false })
      try {
        if (!client.mailbox || client.mailbox.uidValidity.toString() !== row.remote_validity) {
          throw new Error('The Drafts folder changed; synchronize before discarding.')
        }
        if (!client.capabilities.has('UIDPLUS') && !client.capabilities.has('IMAP4rev2')) {
          throw new Error('Safe draft deletion needs UIDPLUS.')
        }
        // If local finalization fails after deletion, the outbox restores the saved revision.
        await db().prepare('UPDATE mail_drafts SET remote_revision=0 WHERE id=?').run(row.id)
        if (
          !(await client.messageDelete(row.remote_uid!, { uid: true })) &&
          (await client.fetchOne(row.remote_uid!, { uid: true }, { uid: true }))
        ) {
          throw new Error('The server did not discard this draft. Try again.')
        }
        const scope = await mailboxScope()
        await db()
          .prepare(
            `DELETE FROM messages WHERE uid=? AND mailbox_id IN (SELECT id FROM mailboxes WHERE path=? AND uid_validity=? AND ${scope.sql})`,
          )
          .run(row.remote_uid, row.remote_folder, row.remote_validity, ...scope.params)
      } finally {
        lock.release()
      }
    })
  } finally {
    await client.logout().catch(() => client.close())
  }
}
/**
 * Sends an editable draft from another mail account. A copy already saved to the old account's
 * Drafts folder is removed there; the next save writes it to the new account's Drafts.
 */
export async function moveDraftToAccount(id: string, mailAccountId: number, revision: number) {
  const target = await getMailAccount(mailAccountId)
  return await withDraftClaim(id, async row => {
    requireEditable(row, revision)
    if (row.mail_account_id === target.id) return await getDraft(id)
    await inDraftScope(id, () => deleteRemoteDraft(row))
    if (
      !(
        await db()
          .prepare(
            `UPDATE mail_drafts SET mail_account_id=?,remote_uid=NULL,remote_folder=NULL,remote_validity=NULL,remote_revision=0,
            revision=revision+1,updated_at=? WHERE id=? AND revision=? AND state='draft'`,
          )
          .run(target.id, Date.now(), id, revision)
      ).changes
    ) {
      throw createError({ statusCode: 409, message: 'This draft changed elsewhere. Reopen it.' })
    }
    return await getDraft(id)
  })
}
export async function discardDraft(id: string, revision?: number) {
  return await withDraftClaim(id, async row => {
    requireEditable(row, revision)
    return await inDraftScope(id, () => discardDraftInScope(row))
  })
}
async function discardDraftInScope(row: DraftRow) {
  const id = row.id
  await deleteRemoteDraft(row)
  if (
    !(
      await db()
        .prepare("DELETE FROM mail_drafts WHERE id=? AND state='draft' AND revision=?")
        .run(id, row.revision)
    ).changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'This draft changed while it was being discarded. Reopen it.',
    })
  }
  await publishEvent('mail', { kind: 'draft-discarded' })
  return { discarded: true }
}
