import MailComposer from 'nodemailer/lib/mail-composer'
import { db } from './db'
import { mailAddress } from './accounts'
import { draftSchema, inDraftScope, draftRow } from './mail-compose'

export async function buildDraftMail(id: string, keepBcc = false) {
  return await inDraftScope(id, async () => await buildDraftMailInScope(id, keepBcc))
}
async function buildDraftMailInScope(id: string, keepBcc: boolean) {
  const row = await draftRow(id)
  const data = draftSchema.parse({ ...JSON.parse(row.data), revision: row.revision })
  const files = data.attachmentIds.length
    ? await db()
        .prepare(
          `SELECT id,filename,content_type,data FROM mail_draft_attachments
           WHERE draft_id=? AND id IN (${data.attachmentIds.map(() => '?').join(',')})`,
        )
        .all<{ id: string; filename: string; content_type: string; data: Uint8Array }>(
          id,
          ...data.attachmentIds,
        )
    : []
  const byId = new Map(files.map(file => [file.id, file]))
  const attachments = data.attachmentIds.map(fileId => {
    const file = byId.get(fileId)
    if (!file) throw new Error('A draft attachment is missing.')
    return { filename: file.filename, contentType: file.content_type, content: Buffer.from(file.data) }
  })
  const node = new MailComposer({
    from: await mailAddress(),
    to: data.to,
    cc: data.cc,
    bcc: data.bcc,
    subject: data.subject,
    text: data.text,
    inReplyTo: data.inReplyTo,
    references: data.references,
    messageId: row.message_id,
    date: new Date(row.send_at || row.created_at),
    attachments,
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile()
  node.keepBcc = keepBcc
  return await node.build()
}
