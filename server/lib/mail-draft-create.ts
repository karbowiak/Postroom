import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { db } from './db'
import { mailAddress } from './accounts'
import { accountForMessage, currentMailAccount, getMailAccount, withMailAccount } from './mail-accounts'
import { mailPreferences } from './mail-preferences'
import { mailSource } from './mail-source'
import { publishEvent } from './events'
import { header, address, draftSchema, type DraftInput, getDraft, addDraftAttachment } from './mail-compose'
import { wakeOutbox } from './mail-outbox-wake'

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
