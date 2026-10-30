import type { ParsedMail } from 'mailparser'
import { simpleParser } from 'mailparser'
import { domainToASCII } from 'node:url'
import { db } from '../db'
import { currentAccount } from '../accounts'
import { safeImage } from './media'

export interface RenderMail {
  html: string | null
  senderAddress: string | null
  inlineImages: Record<string, string>
  baseUrl: string | null
}
export function senderAddress(parsed: Pick<ParsedMail, 'from'>) {
  const values = parsed.from?.value || []
  if (values.length !== 1) return null
  const address = values[0]?.address?.trim()
  const at = address?.lastIndexOf('@') ?? -1
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
  if (!address || at < 1 || address.length > 254 || /[\s\x00-\x1f<>]/.test(address)) return null
  const domain = domainToASCII(address.slice(at + 1)).toLowerCase()
  // Domain casing is normalized; the local part remains exact, with no wildcard
  // matching, plus-address stripping, display-name matching or domain-wide grant.
  return domain ? address.slice(0, at) + '@' + domain : null
}
export function cidKey(value: string) {
  try {
    return decodeURIComponent(value.replace(/^cid:/i, '')).trim().replace(/^<|>$/g, '')
  } catch {
    return ''
  }
}
export async function cacheParsedMail(messageId: number, parsed: ParsedMail) {
  const inlineImages: Record<string, string> = Object.create(null)
  let bytes = 0
  let count = 0
  for (const part of parsed.attachments) {
    if (
      !part.contentId ||
      !part.contentType.startsWith('image/') ||
      ++count > 40 ||
      bytes + part.content.length > 6 * 1024 * 1024
    ) {
      continue
    }
    try {
      const data = await safeImage(part.content)
      inlineImages[cidKey(part.contentId)] = data
      bytes += part.content.length
    } catch {
      /* Unsafe/oversized inline attachments stay download-only. */
    }
  }
  const rawBase = parsed.headers.get('content-base') || parsed.headers.get('content-location')
  const baseUrl = typeof rawBase === 'string' ? rawBase : null
  const html =
    typeof parsed.html === 'string' && Buffer.byteLength(parsed.html) <= 2 * 1024 * 1024 ? parsed.html : null
  db()
    .prepare(
      `INSERT INTO mail_render_cache(message_id,html,sender_address,inline_images,base_url,cached_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(message_id) DO UPDATE SET html=excluded.html,sender_address=excluded.sender_address,inline_images=excluded.inline_images,base_url=excluded.base_url,cached_at=excluded.cached_at`,
    )
    .run(messageId, html, senderAddress(parsed), JSON.stringify(inlineImages), baseUrl, Date.now())
  return { html, senderAddress: senderAddress(parsed), inlineImages, baseUrl } satisfies RenderMail
}
function cached(messageId: number): RenderMail | undefined {
  const row = db()
    .prepare('SELECT html,sender_address,inline_images,base_url FROM mail_render_cache WHERE message_id=?')
    .get(messageId) as {
    html: string | null
    sender_address: string | null
    inline_images: string
    base_url: string | null
  } | null
  return row
    ? {
        html: row.html,
        senderAddress: row.sender_address,
        inlineImages: JSON.parse(row.inline_images),
        baseUrl: row.base_url,
      }
    : undefined
}
const pending = new Map<string, Promise<RenderMail>>()
export async function renderMail(messageId: number) {
  const message = db()
    .prepare(
      'SELECT m.uid,m.size,b.path,b.uid_validity FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?',
    )
    .get(messageId) as { uid: number; size: number; path: string; uid_validity: string } | null
  if (!message) throw new Error('Message not found')
  const existing = cached(messageId)
  if (existing) return existing
  if (message.size > 50 * 1024 * 1024) {
    throw new Error('This message is too large for HTML rendering; use its text view.')
  }
  const key = `${currentAccount()!.id}:${messageId}`
  if (pending.has(key)) return pending.get(key)!
  const work = (async () => {
    const { imapClient } = await import('../mail')
    const client = imapClient()
    const timer = setTimeout(() => client.close(), 20_000)
    timer.unref()
    try {
      await client.connect()
      const lock = await client.getMailboxLock(message.path, { readOnly: true })
      try {
        if (!client.mailbox || client.mailbox.uidValidity.toString() !== message.uid_validity) {
          throw new Error('Mailbox changed; synchronize first.')
        }
        const item = await client.fetchOne(message.uid, { source: true }, { uid: true })
        if (!item || !item.source) throw new Error('Message is no longer on the server')
        const parsed = await simpleParser(item.source, { skipTextToHtml: true, skipImageLinks: true })
        return cacheParsedMail(messageId, parsed)
      } finally {
        lock.release()
      }
    } finally {
      clearTimeout(timer)
      await client.logout().catch(() => client.close())
    }
  })()
  pending.set(key, work)
  try {
    return await work
  } finally {
    pending.delete(key)
  }
}
export function senderAllowed(address: string | null) {
  return (
    !!address && !!db().prepare('SELECT 1 FROM mail_sender_permissions WHERE sender_address=?').get(address)
  )
}
export function setSenderAllowed(address: string, allow: boolean) {
  if (allow) {
    db().prepare('INSERT OR IGNORE INTO mail_sender_permissions VALUES(?,?)').run(address, Date.now())
  } else {
    db().prepare('DELETE FROM mail_sender_permissions WHERE sender_address=?').run(address)
  }
}
