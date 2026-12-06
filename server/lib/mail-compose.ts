import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import nodemailer from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { db, withLease, safeError } from './db'
import { currentAccount, mailAddress } from './accounts'
import { accountJobKey, enqueue } from './job-queue'
import {
  accountForMessage,
  currentMailAccount,
  getMailAccount,
  inMessageScope,
  listMailAccounts,
  mailboxScope,
  withMailAccount,
} from './mail-accounts'
import { mailPreferences, mailFolder } from './mail-preferences'
import { smtpCredentials } from './connections'
import { resolvedServerAddresses } from './outbound-servers'
import { imapClient, syncMailbox } from './mail'
import { folderLease, mailLocation, verifyMailbox } from './mail-actions'
import { mailSource } from './mail-source'
import { publishEvent } from './events'
const header = z
  .string()
  .max(998)
  .refine(s => !/[\r\n]/.test(s) && !s.includes(String.fromCharCode(0)), 'Headers must be on one line.')
const address = z.email().max(254)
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
type DraftRow = {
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
const activeTransports = new Set<{
  close: () => void
}>()
export function stopMailWorkers() {
  for (const transport of activeTransports) transport.close()
  activeTransports.clear()
}
/** Runs in the mail account a draft is sent from. */
async function inDraftScope<T>(id: string, work: () => Promise<T>) {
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
async function withDraftClaim<T extends object>(id: string, work: (row: DraftRow) => Promise<T>) {
  const claimed = await withLease(`mail:draft:${id}`, async () => await work(await draftRow(id)))
  if ('skipped' in claimed) {
    throw createError({ statusCode: 409, message: 'This draft is synchronizing. Try again in a moment.' })
  }
  return claimed
}
function requireEditable(row: DraftRow, revision?: number) {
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
function addresses(value: AddressObject | AddressObject[] | undefined) {
  return (Array.isArray(value) ? value : value ? [value] : [])
    .flatMap(item => item.value.map(v => v.address || ''))
    .filter(v => address.safeParse(v).success)
}
export function replyFields(parsed: ParsedMail, mode: 'reply' | 'reply-all' | 'forward', self: string) {
  const unique = (items: string[]) => [
    ...new Map(
      items.filter(v => v.toLowerCase() !== self.toLowerCase()).map(v => [v.toLowerCase(), v]),
    ).values(),
  ]
  const sender = addresses(parsed.replyTo || parsed.from)
  const to =
    mode === 'forward' ? [] : unique(mode === 'reply-all' ? [...sender, ...addresses(parsed.to)] : sender)
  const cc =
    mode === 'reply-all'
      ? unique(addresses(parsed.cc)).filter(v => !to.some(t => t.toLowerCase() === v.toLowerCase()))
      : []
  const subject =
    mode === 'forward'
      ? `Fwd: ${(parsed.subject || '').replace(/^(?:fwd?:\s*)+/i, '')}`
      : /^re:/i.test(parsed.subject || '')
        ? parsed.subject!
        : `Re: ${parsed.subject || ''}`
  const original = (parsed.text || '').slice(0, 500000)
  const quoted =
    mode === 'forward'
      ? `\n\n---------- Forwarded message ----------\nFrom: ${parsed.from?.text || ''}\nDate: ${parsed.date?.toISOString() || ''}\nSubject: ${parsed.subject || ''}\nTo: ${addresses(parsed.to).join(', ')}\n\n${original}`
      : `\n\nOn ${parsed.date?.toLocaleString('en-GB') || 'an earlier date'}, ${parsed.from?.text || 'the sender'} wrote:\n${original
          .split('\n')
          .map(line => '> ' + line)
          .join('\n')}`
  const references =
    mode === 'forward'
      ? []
      : [
          ...new Set([
            ...(Array.isArray(parsed.references)
              ? parsed.references
              : parsed.references
                ? [parsed.references]
                : []),
            ...(parsed.messageId ? [parsed.messageId] : []),
          ]),
        ]
          .filter(v => header.safeParse(v).success)
          .slice(-50)
  return {
    to,
    cc,
    subject,
    text: quoted,
    inReplyTo: mode === 'forward' ? undefined : parsed.messageId,
    references,
  }
}
export async function createDraft(
  mode: 'new' | 'reply' | 'reply-all' | 'forward' = 'new',
  messageId?: number,
  creationId?: string,
  /** Send from this mail account instead of the usual one. */
  mailAccountId?: number,
) {
  if (creationId && mode !== 'new') {
    throw createError({ statusCode: 400, message: 'Creation IDs apply to new drafts.' })
  }
  const id = creationId || randomUUID()
  if (creationId && (await db().prepare('SELECT 1 FROM mail_drafts WHERE id=?').get(id))) {
    return await getDraft(id)
  }
  // Replies and forwards go out from the account the message arrived in; new mail from the default.
  const owner =
    (mailAccountId && (await getMailAccount(mailAccountId))) ||
    (messageId && (await accountForMessage(messageId))) ||
    (await currentMailAccount())
  let parsed: ParsedMail | undefined
  if (mode !== 'new') {
    if (!messageId) {
      throw createError({ statusCode: 400, message: 'Choose a message to reply to or forward.' })
    }
    parsed = await simpleParser(await mailSource(messageId), { skipTextToHtml: true, skipImageLinks: true })
  }
  return owner
    ? await withMailAccount(owner, async () => await insertDraft(id, mode, messageId, owner.id, parsed))
    : await insertDraft(id, mode, messageId, null, parsed)
}
async function insertDraft(
  id: string,
  mode: 'new' | 'reply' | 'reply-all' | 'forward',
  messageId: number | undefined,
  mailAccountId: number | null,
  parsed?: ParsedMail,
) {
  const self = await mailAddress()
  const fields: Partial<DraftInput> = parsed && mode !== 'new' ? replyFields(parsed, mode, self) : {}
  const signature = (await mailPreferences()).signature
  const input = draftSchema.parse({
    id,
    revision: 0,
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    text: signature ? `\n\n-- \n${signature}` : '',
    ...fields,
    ...(fields.text ? { text: (signature ? `\n\n-- \n${signature}` : '') + fields.text } : {}),
  })
  await db()
    .prepare(
      'INSERT INTO mail_drafts(id,mail_account_id,revision,data,message_id,source_message_id,created_at,updated_at) VALUES(?,?,1,?,?,?,?,?)',
    )
    .run(
      id,
      mailAccountId,
      JSON.stringify(input),
      `<postroom.${id}@${self.split('@')[1]}>`,
      messageId || null,
      Date.now(),
      Date.now(),
    )
  if (mode === 'forward' && parsed) {
    let omitted = 0
    for (const attachment of parsed.attachments.filter(
      a => !a.contentId && a.contentDisposition !== 'inline',
    )) {
      try {
        await addDraftAttachment(
          id,
          attachment.filename || 'attachment',
          attachment.contentType,
          attachment.content,
        )
      } catch {
        omitted++
      }
    }
    const files = (await db().prepare('SELECT id FROM mail_draft_attachments WHERE draft_id=?').all(id)) as {
      id: string
    }[]
    const updated = { ...input, attachmentIds: files.map(f => f.id) }
    await db()
      .prepare('UPDATE mail_drafts SET data=?,warning=? WHERE id=?')
      .run(
        JSON.stringify(updated),
        omitted
          ? `${omitted} attachment(s) could not be copied. Download them from the original message and attach them before sending.`
          : null,
        id,
      )
  }
  await publishEvent('mail', { kind: 'draft', draftId: id })
  await wakeOutbox()
  return await getDraft(id)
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
export async function smtpTransport() {
  const smtp = await smtpCredentials()
  const [address] = await resolvedServerAddresses(smtp.host)
  return nodemailer.createTransport({
    host: address!.address,
    port: smtp.port,
    secure: smtp.security !== 'starttls',
    requireTLS: smtp.security === 'starttls',
    auth: { user: smtp.user, pass: smtp.password },
    tls: { servername: smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
}
export async function testSmtp() {
  const transport = await smtpTransport()
  try {
    await transport.verify()
    return { connected: true }
  } finally {
    transport.close()
  }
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
async function fileSent(id: string) {
  const row = await draftRow(id)
  await inDraftScope(id, async () => await fileSentInScope(id))
  if (row.source_message_id && JSON.parse(row.data).inReplyTo) {
    await markAnswered(row.source_message_id).catch(() => {
      // The reply is filed. A moved or missing original does not require another submission.
    })
  }
}
async function markAnswered(messageId: number) {
  await inMessageScope(messageId, async () => {
    const client = await imapClient()
    try {
      await client.connect()
      const source = await mailLocation(messageId)
      await folderLease([source.path], async () => {
        const lock = await client.getMailboxLock(source.path, { readOnly: false })
        try {
          verifyMailbox(client, source)
          const remote = await client.fetchOne(source.uid, { flags: true }, { uid: true })
          if (remote && (await client.messageFlagsAdd(source.uid, ['\\Answered'], { uid: true }))) {
            await db()
              .prepare('UPDATE messages SET flags=? WHERE id=?')
              .run(JSON.stringify([...new Set([...(remote.flags || []), '\\Answered'])].sort()), source.id)
          }
        } finally {
          lock.release()
        }
      })
    } finally {
      await client.logout().catch(() => client.close())
    }
  })
}
async function fileSentInScope(id: string) {
  const row = await draftRow(id)
  const folder = await mailFolder('sent')
  const client = await imapClient()
  try {
    await client.connect()
    await folderLease([folder], async () => {
      const lock = await client.getMailboxLock(folder, { readOnly: false })
      try {
        const existing =
          (await client.search({ header: { 'message-id': row.message_id } }, { uid: true })) || []
        if (!existing.length) {
          const result = await client.append(folder, await buildDraftMail(id, true), ['\\Seen'])
          if (!result) throw new Error('Could not file the sent message.')
        }
      } finally {
        lock.release()
      }
    })
    if (row.remote_uid && row.remote_folder) {
      await folderLease([row.remote_folder], async () => {
        const lock = await client.getMailboxLock(row.remote_folder!, { readOnly: false })
        try {
          if (
            client.mailbox &&
            client.mailbox.uidValidity.toString() === row.remote_validity &&
            (client.capabilities.has('UIDPLUS') || client.capabilities.has('IMAP4rev2'))
          ) {
            await client.messageDelete(row.remote_uid!, { uid: true })
          }
        } finally {
          lock.release()
        }
      })
    }
    await syncMailbox(client, folder)
    await db()
      .prepare("UPDATE mail_drafts SET state='sent',error=NULL,updated_at=? WHERE id=?")
      .run(Date.now(), id)
  } finally {
    await client.logout().catch(() => client.close())
  }
}
/** Queues the outbox for the next send time or pending draft upload; the job queue runs it on time. */
export async function wakeOutbox() {
  const accountId = (await currentAccount())!.id
  if (!(await listMailAccounts()).length) return
  const next = (await db()
    .prepare(
      "SELECT min(at) AS at FROM (SELECT send_at AS at FROM mail_drafts WHERE state='queued' UNION ALL SELECT updated_at+3000 FROM mail_drafts WHERE state='draft' AND revision>remote_revision AND error IS NULL)",
    )
    .get()) as {
    at: number | null
  }
  if (next.at === null) return
  await enqueue('mail:outbox', {
    accountId,
    singletonKey: accountJobKey('mail:outbox', accountId),
    runAt: Math.max(Date.now() + 250, next.at),
    priority: 10,
  })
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
