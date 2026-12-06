import { createError } from 'h3'
import { db, withLease, safeError } from './db'
import { mailAddress } from './accounts'
import { mailPreferences, mailFolder } from './mail-preferences'
import { publishEvent } from './events'
import {
  address,
  draftSchema,
  type DraftInput,
  type DraftRow,
  inDraftScope,
  draftRow,
  getDraft,
  withDraftClaim,
} from './mail-compose'
import { buildDraftMail } from './mail-mime'
import { syncDraft } from './mail-draft-sync'
import { smtpTransport } from './mail-smtp'
import { fileSent } from './mail-sent'
import { wakeOutbox } from './mail-outbox-wake'

const activeTransports = new Set<{
  close: () => void
}>()
export function stopMailWorkers() {
  for (const transport of activeTransports) transport.close()
  activeTransports.clear()
}
export async function queueSend(id: string, revision: number) {
  return await withDraftClaim(id, row => inDraftScope(id, () => queueSendInScope(row, revision)))
}
async function queueSendInScope(row: DraftRow, revision: number) {
  const id = row.id
  if (row.state !== 'draft') return await getDraft(id)
  if (row.revision !== revision) {
    throw createError({
      statusCode: 409,
      message: 'The draft changed. Save the latest version before sending.',
    })
  }
  const data = draftSchema.parse({ ...JSON.parse(row.data), revision: row.revision })
  if (!data.to.length && !data.cc.length && !data.bcc.length) {
    throw createError({ statusCode: 400, message: 'Add at least one recipient.' })
  }
  if ([...data.to, ...data.cc, ...data.bcc].some(value => !address.safeParse(value).success)) {
    throw createError({ statusCode: 400, message: 'Complete each recipient email address before sending.' })
  }
  await mailFolder('sent') // Validate filing before any SMTP submission.
  const queued = await db()
    .prepare(
      "UPDATE mail_drafts SET state='queued',send_at=?,error=NULL,updated_at=? WHERE id=? AND state='draft' AND revision=?",
    )
    .run(Date.now() + (await mailPreferences()).sendDelay * 1000, Date.now(), id, revision)
  if (!queued.changes) {
    throw createError({ statusCode: 409, message: 'This draft changed elsewhere. Reopen it.' })
  }
  await publishEvent('mail', { kind: 'outbox', draftId: id })
  await wakeOutbox()
  return await getDraft(id)
}
export async function cancelSend(id: string) {
  if (
    !(
      await db()
        .prepare(
          "UPDATE mail_drafts SET state='draft',send_at=NULL,updated_at=? WHERE id=? AND state='queued'",
        )
        .run(Date.now(), id)
    ).changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'Submission has already started. It can no longer be cancelled.',
    })
  }
  await publishEvent('mail', { kind: 'outbox', draftId: id })
  return await getDraft(id)
}
export async function processOutbox(
  send?: (id: string) => Promise<void>,
  file: (id: string) => Promise<void> = fileSent,
) {
  send ??= async id => {
    const row = await draftRow(id)
    const data = JSON.parse(row.data) as DraftInput
    let raw: Buffer
    try {
      raw = await buildDraftMail(id, false)
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error('Invalid draft.'), {
        definiteNoSend: true,
      })
    }
    const transport = await smtpTransport()
    activeTransports.add(transport)
    try {
      const result = await transport.sendMail({
        raw,
        envelope: {
          from: await mailAddress(),
          to: [...new Set([...data.to, ...data.cc, ...data.bcc])],
        },
        disableFileAccess: true,
        disableUrlAccess: true,
      })
      if (result.rejected?.length) {
        await db()
          .prepare('UPDATE mail_drafts SET warning=? WHERE id=?')
          .run(`Sent to accepted recipients. Delivery was rejected for: ${result.rejected.join(', ')}.`, id)
      }
    } finally {
      activeTransports.delete(transport)
      transport.close()
    }
  }
  return await withLease('mail:outbox', async () => {
    // A previous process died after claiming submission. Never blindly send it again.
    await db()
      .prepare(
        "UPDATE mail_drafts SET state='uncertain',error='Submission was interrupted. Check delivery before composing a replacement.' WHERE state='sending'",
      )
      .run()
    const queued = (await db()
      .prepare("SELECT id FROM mail_drafts WHERE state='queued' AND send_at<=? ORDER BY send_at LIMIT 5")
      .all(Date.now())) as {
      id: string
    }[]
    for (const { id } of queued) {
      if (
        !(
          await db()
            .prepare("UPDATE mail_drafts SET state='sending',updated_at=? WHERE id=? AND state='queued'")
            .run(Date.now(), id)
        ).changes
      ) {
        continue
      }
      await publishEvent('mail', { kind: 'outbox', draftId: id })
      try {
        // Each message goes out through its own account's server.
        await inDraftScope(id, async () => await send!(id))
        await db()
          .prepare("UPDATE mail_drafts SET state='sent-unfiled',updated_at=?,error=NULL WHERE id=?")
          .run(Date.now(), id)
      } catch (error) {
        const e = error as {
          responseCode?: number
          command?: string
          code?: string
          definiteNoSend?: boolean
        }
        // Nodemailer labels socket failures CONN even after DATA. That label is
        // not evidence that the message was never accepted.
        const definite =
          e.definiteNoSend ||
          (e.responseCode !== undefined && e.responseCode >= 400 && e.responseCode < 600) ||
          ['EAUTH', 'ENOAUTH', 'EDNS'].includes(e.code || '') ||
          ['MAIL FROM', 'RCPT TO'].includes(e.command || '') ||
          e.command?.startsWith('AUTH ')
        await db()
          .prepare('UPDATE mail_drafts SET state=?,error=?,updated_at=? WHERE id=?')
          .run(definite ? 'draft' : 'uncertain', safeError(error), Date.now(), id)
      }
    }
    const pendingFiling = (await db()
      .prepare("SELECT id FROM mail_drafts WHERE state='sent-unfiled' ORDER BY updated_at LIMIT 5")
      .all()) as {
      id: string
    }[]
    for (const row of pendingFiling) {
      try {
        const filed = await withLease(`mail:draft:${row.id}`, async () => await file(row.id))
        if (filed && typeof filed === 'object' && 'skipped' in filed) {
          throw new Error('Draft synchronization is finishing. Sent filing will retry.')
        }
        await db()
          .prepare("UPDATE mail_drafts SET state='sent',error=NULL,updated_at=? WHERE id=?")
          .run(Date.now(), row.id)
      } catch (error) {
        await db()
          .prepare('UPDATE mail_drafts SET error=? WHERE id=?')
          .run('Mail was submitted; saving its Sent copy is pending. ' + safeError(error), row.id)
      }
    }
    // Draft uploads are independent of SMTP. Recover unsynced revisions after a restart.
    const pendingDrafts = (await db()
      .prepare(
        "SELECT id FROM mail_drafts WHERE state='draft' AND revision>remote_revision AND updated_at<? AND (error IS NULL OR updated_at<?) ORDER BY updated_at LIMIT 3",
      )
      .all(Date.now() - 3000, Date.now() - 60000)) as {
      id: string
    }[]
    for (const row of pendingDrafts) {
      try {
        await syncDraft(row.id)
      } catch {
        /* Exposed on the draft; the next scheduled pass retries. */
      }
    }
    if (queued.length || pendingFiling.length || pendingDrafts.length) {
      await publishEvent('mail', { kind: 'outbox' })
    }
    await wakeOutbox()
    return { processed: queued.length }
  })
}
