import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import nodemailer from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { db, withLease, safeError } from './db'
import { credentials, currentAccount, getAccount } from './accounts'
import { withAccount } from './account-context'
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
    text: z.string().max(1_000_000),
    inReplyTo: header.optional(),
    references: z.array(header).max(50).default([]),
    attachmentIds: z.array(z.string().uuid()).max(30).default([]),
  })
  .strict()
export type DraftInput = z.infer<typeof draftSchema>
type DraftRow = {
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
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const activeTransports = new Set<{ close: () => void }>()
export function stopMailWorkers() {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  for (const transport of activeTransports) transport.close()
  activeTransports.clear()
}
export function draftRow(id: string) {
  const row = db().prepare('SELECT * FROM mail_drafts WHERE id=?').get(id) as DraftRow | null
  if (!row) throw createError({ statusCode: 404, message: 'Draft not found.' })
  return row
}
export function getDraft(id: string) {
  const row = draftRow(id)
  return {
    ...(JSON.parse(row.data) as DraftInput),
    revision: row.revision,
    state: row.state,
    error: row.error,
    warning: row.warning,
    messageId: row.message_id,
    sendAt: row.send_at,
    updatedAt: row.updated_at,
    attachments: db()
      .prepare(
        'SELECT id,filename,content_type AS contentType,size FROM mail_draft_attachments WHERE draft_id=?',
      )
      .all(id),
  }
}
export function listDrafts() {
  return db()
    .prepare(
      "SELECT id,revision,state,error,warning,send_at AS sendAt,updated_at AS updatedAt,json_extract(data,'$.subject') AS subject,json_extract(data,'$.to') AS recipients FROM mail_drafts ORDER BY updated_at DESC LIMIT 100",
    )
    .all()
}
export function saveDraft(raw: DraftInput) {
  const input = draftSchema.parse(raw)
  const row = draftRow(input.id)
  if (row.state !== 'draft') {
    throw createError({ statusCode: 409, message: 'This draft is queued or has already been submitted.' })
  }
  if (
    input.attachmentIds.some(
      id => !db().prepare('SELECT 1 FROM mail_draft_attachments WHERE id=? AND draft_id=?').get(id, input.id),
    )
  ) {
    throw createError({ statusCode: 400, message: 'An attachment does not belong to this draft.' })
  }
  if (
    !db()
      .prepare(
        "UPDATE mail_drafts SET data=?,revision=revision+1,updated_at=?,error=NULL WHERE id=? AND revision=? AND state='draft'",
      )
      .run(JSON.stringify(input), Date.now(), input.id, input.revision).changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'This draft changed in another tab. Reopen it before editing.',
    })
  }
  for (const fileId of (JSON.parse(row.data) as DraftInput).attachmentIds) {
    if (!input.attachmentIds.includes(fileId)) {
      db().prepare('DELETE FROM mail_draft_attachments WHERE id=? AND draft_id=?').run(fileId, input.id)
    }
  }
  publishEvent('mail', { kind: 'draft', draftId: input.id })
  wakeOutbox()
  return getDraft(input.id)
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
  const original = (parsed.text || '').slice(0, 500_000)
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
) {
  if (creationId && mode !== 'new') {
    throw createError({ statusCode: 400, message: 'Creation IDs apply to new drafts.' })
  }
  const id = creationId || randomUUID()
  if (creationId && db().prepare('SELECT 1 FROM mail_drafts WHERE id=?').get(id)) return getDraft(id)
  const self = currentAccount()!.email
  let fields: Partial<DraftInput> = {}
  let parsed: ParsedMail | undefined
  if (mode !== 'new') {
    if (!messageId) {
      throw createError({ statusCode: 400, message: 'Choose a message to reply to or forward.' })
    }
    parsed = await simpleParser(await mailSource(messageId), { skipTextToHtml: true, skipImageLinks: true })
    fields = replyFields(parsed, mode, self)
  }
  const signature = mailPreferences().signature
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
  db()
    .prepare(
      'INSERT INTO mail_drafts(id,revision,data,message_id,source_message_id,created_at,updated_at) VALUES(?,1,?,?,?,?,?)',
    )
    .run(
      id,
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
        addDraftAttachment(
          id,
          attachment.filename || 'attachment',
          attachment.contentType,
          attachment.content,
        )
      } catch {
        omitted++
      }
    }
    const files = db().prepare('SELECT id FROM mail_draft_attachments WHERE draft_id=?').all(id) as {
      id: string
    }[]
    const updated = { ...input, attachmentIds: files.map(f => f.id) }
    db()
      .prepare('UPDATE mail_drafts SET data=?,warning=? WHERE id=?')
      .run(
        JSON.stringify(updated),
        omitted
          ? `${omitted} attachment(s) could not be copied. Download them from the original message and attach them before sending.`
          : null,
        id,
      )
  }
  publishEvent('mail', { kind: 'draft', draftId: id })
  wakeOutbox()
  return getDraft(id)
}
export function addDraftAttachment(draftId: string, name: string, contentType: string, data: Buffer) {
  if (draftRow(draftId).state !== 'draft') {
    throw createError({ statusCode: 409, message: 'Only editable drafts accept attachments.' })
  }
  const usage = db()
    .prepare(
      'SELECT count(*) AS n,coalesce(sum(size),0) AS size FROM mail_draft_attachments WHERE draft_id=?',
    )
    .get(draftId) as { n: number; size: number }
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
  db()
    .prepare('INSERT INTO mail_draft_attachments VALUES(?,?,?,?,?,?,?)')
    .run(id, draftId, filename, type, data.length, data, Date.now())
  return { id, filename, contentType: type, size: data.length }
}
export async function buildDraftMail(id: string, keepBcc = false) {
  const row = draftRow(id)
  const data = draftSchema.parse({ ...JSON.parse(row.data), revision: row.revision })
  const attachments = data.attachmentIds.map(fileId => {
    const file = db()
      .prepare('SELECT filename,content_type,data FROM mail_draft_attachments WHERE draft_id=? AND id=?')
      .get(id, fileId) as { filename: string; content_type: string; data: Uint8Array } | null
    if (!file) throw new Error('A draft attachment is missing.')
    return { filename: file.filename, contentType: file.content_type, content: Buffer.from(file.data) }
  })
  const node = new MailComposer({
    from: currentAccount()!.email,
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
  return node.build()
}
export async function syncDraft(id: string) {
  return withLease(`mail:draft:${id}`, async () => {
    const row = draftRow(id)
    if (row.state !== 'draft') return getDraft(id)
    const folder = mailFolder('drafts')
    const raw = await buildDraftMail(id, true)
    const client = imapClient()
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
          db()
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
      publishEvent('mail', { kind: 'draft-uploaded', folder })
      return getDraft(id)
    } catch (error) {
      db().prepare('UPDATE mail_drafts SET error=? WHERE id=?').run(safeError(error), id)
      throw error
    } finally {
      await client.logout().catch(() => client.close())
    }
  })
}
export async function smtpTransport() {
  const smtp = smtpCredentials()
  const [address] = await resolvedServerAddresses(smtp.host)
  return nodemailer.createTransport({
    host: address!.address,
    port: smtp.port,
    secure: smtp.security !== 'starttls',
    requireTLS: smtp.security === 'starttls',
    auth: { user: smtp.user, pass: smtp.password },
    tls: { servername: smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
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
export function queueSend(id: string, revision: number) {
  const row = draftRow(id)
  if (row.state !== 'draft') return getDraft(id)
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
  mailFolder('sent') // Validate filing before any SMTP submission.
  db()
    .prepare(
      "UPDATE mail_drafts SET state='queued',send_at=?,error=NULL,updated_at=? WHERE id=? AND state='draft' AND revision=?",
    )
    .run(Date.now() + mailPreferences().sendDelay * 1000, Date.now(), id, revision)
  publishEvent('mail', { kind: 'outbox', draftId: id })
  wakeOutbox()
  return getDraft(id)
}
export function cancelSend(id: string) {
  if (
    !db()
      .prepare("UPDATE mail_drafts SET state='draft',send_at=NULL,updated_at=? WHERE id=? AND state='queued'")
      .run(Date.now(), id).changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'Submission has already started. It can no longer be cancelled.',
    })
  }
  publishEvent('mail', { kind: 'outbox', draftId: id })
  return getDraft(id)
}
export async function discardDraft(id: string) {
  const row = draftRow(id)
  if (row.state !== 'draft') {
    throw createError({ statusCode: 409, message: 'Only an editable draft can be discarded.' })
  }
  if (row.remote_uid && row.remote_folder) {
    const client = imapClient()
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
          if (!(await client.messageDelete(row.remote_uid!, { uid: true }))) {
            throw new Error('The server did not discard this draft. Try again.')
          }
          db()
            .prepare(
              'DELETE FROM messages WHERE uid=? AND mailbox_id IN (SELECT id FROM mailboxes WHERE path=? AND uid_validity=?)',
            )
            .run(row.remote_uid, row.remote_folder, row.remote_validity)
        } finally {
          lock.release()
        }
      })
    } finally {
      await client.logout().catch(() => client.close())
    }
  }
  if (
    !db().prepare("DELETE FROM mail_drafts WHERE id=? AND state='draft' AND revision=?").run(id, row.revision)
      .changes
  ) {
    throw createError({
      statusCode: 409,
      message: 'This draft changed while it was being discarded. Reopen it.',
    })
  }
  publishEvent('mail', { kind: 'draft-discarded' })
  return { discarded: true }
}
async function fileSent(id: string) {
  const row = draftRow(id)
  const folder = mailFolder('sent')
  const client = imapClient()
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
    db().prepare("UPDATE mail_drafts SET state='sent',error=NULL,updated_at=? WHERE id=?").run(Date.now(), id)
    if (row.source_message_id && JSON.parse(row.data).inReplyTo) {
      // Failure to update the original must never retry SMTP or obscure a saved Sent copy.
      try {
        const source = mailLocation(row.source_message_id)
        await folderLease([source.path], async () => {
          const lock = await client.getMailboxLock(source.path, { readOnly: false })
          try {
            verifyMailbox(client, source)
            const remote = await client.fetchOne(source.uid, { flags: true }, { uid: true })
            if (remote && (await client.messageFlagsAdd(source.uid, ['\\Answered'], { uid: true }))) {
              db()
                .prepare('UPDATE messages SET flags=? WHERE id=?')
                .run(JSON.stringify([...new Set([...(remote.flags || []), '\\Answered'])].sort()), source.id)
            }
          } finally {
            lock.release()
          }
        })
      } catch {
        /* The original may have been moved or removed in another client. */
      }
    }
  } finally {
    await client.logout().catch(() => client.close())
  }
}
export function wakeOutbox() {
  const accountId = currentAccount()!.id
  if (!credentials().mail.password) return
  clearTimeout(timers.get(accountId))
  const next = db()
    .prepare(
      "SELECT min(at) AS at FROM (SELECT send_at AS at FROM mail_drafts WHERE state='queued' UNION ALL SELECT updated_at+3000 FROM mail_drafts WHERE state='draft' AND revision>remote_revision AND error IS NULL)",
    )
    .get() as { at: number | null }
  const delay = next.at === null ? 60_000 : Math.max(250, next.at - Date.now())
  const timer = setTimeout(
    () => {
      timers.delete(accountId)
      if (getAccount(accountId)) void withAccount(accountId, () => processOutbox()).catch(() => {})
    },
    Math.min(delay, 60_000),
  )
  timer.unref()
  timers.set(accountId, timer)
}
export async function processOutbox(
  send: (id: string) => Promise<void> = async id => {
    const row = draftRow(id)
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
        envelope: { from: currentAccount()!.email, to: [...new Set([...data.to, ...data.cc, ...data.bcc])] },
        disableFileAccess: true,
        disableUrlAccess: true,
      })
      if (result.rejected?.length) {
        db()
          .prepare('UPDATE mail_drafts SET warning=? WHERE id=?')
          .run(`Sent to accepted recipients. Delivery was rejected for: ${result.rejected.join(', ')}.`, id)
      }
    } finally {
      activeTransports.delete(transport)
      transport.close()
    }
  },
  file: (id: string) => Promise<void> = fileSent,
) {
  return withLease('mail:outbox', async () => {
    // A previous process died after claiming submission. Never blindly send it again.
    db()
      .prepare(
        "UPDATE mail_drafts SET state='uncertain',error='Submission was interrupted. Check delivery before composing a replacement.' WHERE state='sending'",
      )
      .run()
    const queued = db()
      .prepare("SELECT id FROM mail_drafts WHERE state='queued' AND send_at<=? ORDER BY send_at LIMIT 5")
      .all(Date.now()) as { id: string }[]
    for (const { id } of queued) {
      if (
        !db()
          .prepare("UPDATE mail_drafts SET state='sending',updated_at=? WHERE id=? AND state='queued'")
          .run(Date.now(), id).changes
      ) {
        continue
      }
      publishEvent('mail', { kind: 'outbox', draftId: id })
      try {
        await send(id)
        db()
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
        db()
          .prepare('UPDATE mail_drafts SET state=?,error=?,updated_at=? WHERE id=?')
          .run(definite ? 'draft' : 'uncertain', safeError(error), Date.now(), id)
      }
    }
    const pendingFiling = db()
      .prepare("SELECT id FROM mail_drafts WHERE state='sent-unfiled' ORDER BY updated_at LIMIT 5")
      .all() as { id: string }[]
    for (const row of pendingFiling) {
      try {
        const filed = await withLease(`mail:draft:${row.id}`, () => file(row.id))
        if (filed && typeof filed === 'object' && 'skipped' in filed) {
          throw new Error('Draft synchronization is finishing. Sent filing will retry.')
        }
        db()
          .prepare("UPDATE mail_drafts SET state='sent',error=NULL,updated_at=? WHERE id=?")
          .run(Date.now(), row.id)
      } catch (error) {
        db()
          .prepare('UPDATE mail_drafts SET error=? WHERE id=?')
          .run('Mail was submitted; saving its Sent copy is pending. ' + safeError(error), row.id)
      }
    }
    // Draft uploads are independent of SMTP. Recover unsynced revisions after a restart.
    const pendingDrafts = db()
      .prepare(
        "SELECT id FROM mail_drafts WHERE state='draft' AND revision>remote_revision AND updated_at<? AND (error IS NULL OR updated_at<?) ORDER BY updated_at LIMIT 3",
      )
      .all(Date.now() - 3000, Date.now() - 60_000) as { id: string }[]
    for (const row of pendingDrafts) {
      try {
        await syncDraft(row.id)
      } catch {
        /* Exposed on the draft; the next scheduled pass retries. */
      }
    }
    if (queued.length || pendingFiling.length || pendingDrafts.length) {
      publishEvent('mail', { kind: 'outbox' })
    }
    wakeOutbox()
    return { processed: queued.length }
  })
}
