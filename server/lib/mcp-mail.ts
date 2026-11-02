import { simpleParser } from 'mailparser'
import { createError } from 'h3'
import { db, withLease } from './db'
import { mailSource } from './mail-source'
import { addDraftAttachment, getDraft, draftRow, discardDraft } from './mail-compose'
import { listTags, bundleCounts, selectionTags, tagSchema, saveTag } from './tags'
import { keywordStatus } from './mail-keywords'
import { roleMailboxIds } from './mail-collections'
import { publishEvent } from './events'
export const mailCollectionNames = ['sent', 'junk', 'trash', 'archive', 'drafts', 'outbox'] as const
export async function mailLabels(input: {
  folder?: string
  collection?: (typeof mailCollectionNames)[number]
  messageIds?: number[]
  /** One mail account's folder or special mailbox; without it, all accounts. */
  mailAccountId?: number
}) {
  return {
    tags: await listTags(),
    counts: await bundleCounts(
      input.collection
        ? {
            mailboxIds: await roleMailboxIds(input.collection, input.mailAccountId),
            excludeDraftCopies: input.collection === 'drafts' || input.collection === 'outbox',
          }
        : { folder: input.folder, mailAccountId: input.mailAccountId },
    ),
    selection: input.messageIds ? await selectionTags(input.messageIds) : undefined,
    mirroring: await keywordStatus(),
  }
}
export async function updateMailLabel(id: number, input: unknown) {
  return await saveTag(tagSchema.parse(input), id)
}
export async function readAttachment(id: number, index: number, offset: number, length: number) {
  const parsed = await simpleParser(await mailSource(id), { skipTextToHtml: true, skipImageLinks: true })
  const attachment = parsed.attachments[index]
  if (!attachment) throw createError({ statusCode: 404, message: 'Attachment not found.' })
  const chunk = attachment.content.subarray(offset, offset + length)
  return {
    filename: attachment.filename || 'attachment',
    contentType: attachment.contentType,
    size: attachment.size,
    encoding: 'base64',
    data: chunk.toString('base64'),
    offset,
    nextOffset: offset + length < attachment.size ? offset + length : null,
    text: attachment.contentType.startsWith('text/') ? chunk.toString('utf8') : undefined,
  }
}
export async function attachBase64(draftId: string, filename: string, contentType: string, data: string) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw createError({ statusCode: 400, message: 'Supply canonical base64 attachment bytes.' })
  }
  const attachment = await addDraftAttachment(draftId, filename, contentType, Buffer.from(data, 'base64'))
  const draft = await getDraft(draftId)
  return {
    attachment,
    draft,
    instruction:
      'Use mail_draft_save with the current revision and add this attachment ID to attachmentIds before sending.',
  }
}
export async function discardVersionedDraft(id: string, revision: number) {
  const result = await withLease(`mail:draft:${id}`, async () => {
    if ((await draftRow(id)).revision !== revision) {
      throw createError({
        statusCode: 409,
        message: 'This draft changed. Read it again before approving deletion.',
      })
    }
    await discardDraft(id)
    return { discarded: true, id }
  })
  if ('skipped' in result) {
    throw createError({
      statusCode: 409,
      message: 'This draft is synchronizing. Read it again after synchronization before deleting.',
    })
  }
  return result
}
export async function deleteUnusedLabel(id: number) {
  const count = (
    (await db()
      .prepare("SELECT COUNT(*) AS n FROM mail_annotations WHERE tag_id=? AND state!='rejected'")
      .get(id)) as {
      n: number
    }
  ).n
  const jobs = await db()
    .prepare(
      "SELECT 1 FROM work_items WHERE kind='mirror' AND ref=? AND state NOT IN ('done','cancelled') LIMIT 1",
    )
    .get(id)
  const remote = await db()
    .prepare(
      'SELECT 1 FROM messages m,jsonb_array_elements_text(m.flags) f JOIN mail_tags t ON t.imap_keyword=f.value WHERE t.id=? LIMIT 1',
    )
    .get(id)
  if (count || jobs || remote) {
    throw createError({
      statusCode: 409,
      message:
        'Remove this label from all messages and finish IMAP mirroring before deleting the label definition.',
    })
  }
  if (!(await db().prepare('DELETE FROM mail_tags WHERE id=?').run(id)).changes) {
    throw createError({ statusCode: 404, message: 'Label not found.' })
  }
  await publishEvent('tags', { kind: 'definition-deleted', tagId: id })
  return { deleted: true, id }
}
