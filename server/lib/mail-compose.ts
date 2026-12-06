import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { db, withLease } from './db'
import { getMailAccount, withMailAccount } from './mail-accounts'
import { publishEvent } from './events'
import { wakeOutbox } from './mail-outbox-wake'

export const header = z
  .string()
  .max(998)
  .refine(s => !/[\r\n]/.test(s) && !s.includes(String.fromCharCode(0)), 'Headers must be on one line.')
export const address = z.email().max(254)
export const draftSchema = z
  .object({
    id: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    to: z.array(header.max(254)).max(100),
    cc: z.array(header.max(254)).max(100).default([]),
    bcc: z.array(header.max(254)).max(100).default([]),
    subject: header,
    text: z.string().max(1000000),
    inReplyTo: header.optional(),
    references: z.array(header).max(50).default([]),
    attachmentIds: z.array(z.string().uuid()).max(30).default([]),
  })
  .strict()
export type DraftInput = z.infer<typeof draftSchema>
export type DraftRow = {
  mail_account_id: number | null
  warning: string | null
  remote_revision: number
  id: string
  revision: number
  data: string
  message_id: string
  state: string
  error: string | null
  source_message_id: number | null
  remote_uid: number | null
  remote_validity: string | null
  remote_folder: string | null
  send_at: number | null
  created_at: number
  updated_at: number
}
/** Runs in the mail account a draft is sent from. */
export async function inDraftScope<T>(id: string, work: () => Promise<T>) {
  const row = await db()
    .prepare('SELECT mail_account_id FROM mail_drafts WHERE id=?')
    .get<{ mail_account_id: number | null }>(id)
  return row?.mail_account_id
    ? await withMailAccount(await getMailAccount(row.mail_account_id), work)
    : await work()
}
export async function draftRow(id: string) {
  const row = (await db().prepare('SELECT * FROM mail_drafts WHERE id=?').get(id)) as DraftRow | null
  if (!row) throw createError({ statusCode: 404, message: 'Draft not found.' })
  return row
}
export async function getDraft(id: string) {
  const row = await draftRow(id)
  return {
    ...(JSON.parse(row.data) as DraftInput),
    revision: row.revision,
    state: row.state,
    error: row.error,
    warning: row.warning,
    mailAccountId: row.mail_account_id,
    messageId: row.message_id,
    sendAt: row.send_at,
    updatedAt: row.updated_at,
    attachments: await db()
      .prepare(
        'SELECT id,filename,content_type AS "contentType",size FROM mail_draft_attachments WHERE draft_id=?',
      )
      .all<{ id: string; filename: string; contentType: string; size: number }>(id),
  }
}
export async function listDrafts() {
  return await db()
    .prepare(
      'SELECT id,revision,state,error,warning,send_at AS "sendAt",updated_at AS "updatedAt",(data->>\'subject\') AS subject,(data->>\'to\') AS recipients FROM mail_drafts ORDER BY updated_at DESC LIMIT 100',
    )
    .all()
}
export async function withDraftClaim<T extends object>(id: string, work: (row: DraftRow) => Promise<T>) {
  const claimed = await withLease(`mail:draft:${id}`, async () => await work(await draftRow(id)))
  if ('skipped' in claimed) {
    throw createError({ statusCode: 409, message: 'This draft is synchronizing. Try again in a moment.' })
  }
  return claimed
}
export function requireEditable(row: DraftRow, revision?: number) {
  if (row.state !== 'draft') {
    throw createError({ statusCode: 409, message: 'This draft is queued or has already been submitted.' })
  }
  if (revision !== undefined && revision !== row.revision) {
    throw createError({ statusCode: 409, message: 'This draft changed elsewhere. Reopen it.' })
  }
}
export async function saveDraft(raw: DraftInput) {
  const input = draftSchema.parse(raw)
  return await withDraftClaim(input.id, async row => {
    requireEditable(row, input.revision)
    return await saveDraftRevision(input, row)
  })
}
async function saveDraftRevision(input: DraftInput, row: DraftRow) {
  if (input.attachmentIds.length) {
    const rows = await db()
      .prepare(
        'SELECT id FROM mail_draft_attachments WHERE draft_id=? AND id IN (' +
          input.attachmentIds.map(() => '?').join(',') +
          ')',
      )
      .all(input.id, ...input.attachmentIds)
    if (rows.length !== new Set(input.attachmentIds).size) {
      throw createError({ statusCode: 400, message: 'An attachment does not belong to this draft.' })
    }
  }
  if (
    !(
      await db()
        .prepare(
          "UPDATE mail_drafts SET data=?,revision=revision+1,updated_at=?,error=NULL WHERE id=? AND revision=? AND state='draft'",
        )
        .run(JSON.stringify(input), Date.now(), input.id, input.revision)
    ).changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'This draft changed in another tab. Reopen it before editing.',
    })
  }
  for (const fileId of (JSON.parse(row.data) as DraftInput).attachmentIds) {
    if (!input.attachmentIds.includes(fileId)) {
      await db().prepare('DELETE FROM mail_draft_attachments WHERE id=? AND draft_id=?').run(fileId, input.id)
    }
  }
  await publishEvent('mail', { kind: 'draft', draftId: input.id })
  await wakeOutbox()
  return await getDraft(input.id)
}
export async function addDraftAttachment(draftId: string, name: string, contentType: string, data: Buffer) {
  if ((await draftRow(draftId)).state !== 'draft') {
    throw createError({ statusCode: 409, message: 'Only editable drafts accept attachments.' })
  }
  const usage = (await db()
    .prepare(
      'SELECT count(*) AS n,coalesce(sum(size)::double precision,0) AS size FROM mail_draft_attachments WHERE draft_id=?',
    )
    .get(draftId)) as {
    n: number
    size: number
  }
  if (
    !data.length ||
    data.length > 10 * 1024 * 1024 ||
    usage.size + data.length > 20 * 1024 * 1024 ||
    usage.n >= 30
  ) {
    throw createError({
      statusCode: 413,
      message: 'Attachments are limited to 10 MB each and 20 MB per draft.',
    })
  }
  const filename =
    name
      .replace(/[\r\n]/g, '')
      .replaceAll(String.fromCharCode(0), '')
      .split(/[\\/]/)
      .at(-1)!
      .slice(0, 200) || 'attachment'
  const type = /^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+$/i.test(contentType)
    ? contentType
    : 'application/octet-stream'
  const id = randomUUID()
  await db()
    .prepare(
      'INSERT INTO mail_draft_attachments(id,draft_id,filename,content_type,size,data,created_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(id, draftId, filename, type, data.length, data, Date.now())
  return { id, filename, contentType: type, size: data.length }
}
