// Mail helpers over the contract's types, ported from the Nuxt reference (shared/mail.ts,
// app/utils/mail-presentation.ts).
import type { Schemas } from '../api/client'
import type { MailAttachment } from '../api/types'
import { shortMonths, toMillis } from './format'
import { shortWeekdays, zonedClock, zonedParts } from './time'

export type { MailAttachment, MailMessage, MailSummary, MailTag, Placement, TagColor } from '../api/types'

export const mailRoles = ['drafts', 'outbox', 'sent', 'junk', 'trash', 'archive'] as const
export type MailRole = (typeof mailRoles)[number]
export type MailCollection = Exclude<MailRole, 'drafts' | 'outbox'>

export const mailRoleLabels: Record<MailRole, string> = {
  drafts: 'Drafts', outbox: 'Outbox', sent: 'Sent', junk: 'Junk', trash: 'Deleted', archive: 'Archive',
}

/** List tabs over the current mailbox. */
export const mailTabs = ['all', 'unread', 'starred', 'attachments'] as const
export type MailTab = (typeof mailTabs)[number]
export const mailTabLabels: Record<MailTab, string> = { all: 'All', unread: 'Unread', starred: 'Starred', attachments: 'Attachments' }

export function fileAttachments(attachments: MailAttachment[] | undefined) {
  return (attachments || []).filter(file => !file.inline)
}

/** Addresses in a recipients string: separated by commas, semicolons or new lines. */
export function splitRecipients(text: string) {
  return text.split(/[,;\n]/).map(item => item.trim()).filter(Boolean)
}

export const isUnread = (mail: { seen: boolean }) => !mail.seen
export const isStarred = (mail: { flagged: boolean }) => mail.flagged

/** `"Ada Lovelace" <ada@example.test>` → name and address. */
/** A sender's name and address from `Name <address>` or a bare address; `displayName` (the API's senderName) wins when set. */
export function mailSender(value = '', displayName = '') {
  const match = value.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
  const address = (match?.[2] ?? value).trim()
  return { name: displayName.trim() || match?.[1]?.trim() || address, address }
}

/** Sender name and address from a MessageSummary or MessageDetail. */
export function messageSender(message: { fromName: string; fromAddress: string }) {
  return { name: message.fromName.trim() || message.fromAddress, address: message.fromAddress }
}

/** Formats typed message addresses for display (e.g. To / Cc lines). */
export function formatAddresses(addresses: readonly Schemas['MessageAddress'][], roles: readonly Schemas['AddressRole'][] = ['to']) {
  return addresses
    .filter(a => roles.includes(a.role))
    .map(a => a.name.trim() ? `${a.name.trim()} <${a.address}>` : a.address)
    .join(', ')
}

/** Entities and Markdown links in a stored snippet, as the reference's mailPreview strips them. */
export function mailPreview(value = '') {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return value
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? match
      const point = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ''
    })
    .replace(/!\[[^\]]*\]\(https?:\/\/[^)\s]*(?:\)|$)/g, '')
    .replace(/\[([^\]]*)\]\(https?:\/\/[^)\s]*(?:\)|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}


/** The list date in the display zone: a clock time today, "Yesterday", a weekday this week, else a day and month. */
export function mailListDate(value: string | number | null | undefined, now: number) {
  const input = typeof value === 'number' ? toMillis(value) : value
  const p = zonedParts(input)
  const today = zonedParts(now)
  if (!p || !today) return 'Unknown date'
  const age = today.serial - p.serial
  if (age === 0) return zonedClock(input)
  if (age === 1) return 'Yesterday'
  if (age > 1 && age < 7) return shortWeekdays[p.weekday]!
  return `${p.day} ${shortMonths[p.month - 1]}${p.year === today.year ? '' : ` ${p.year}`}`
}

/** The reader's date in the display zone: "7 Dec 2026 at 10:42". */
export function mailHeaderDate(value: string | number | null | undefined) {
  const input = typeof value === 'number' ? toMillis(value) : value
  const p = zonedParts(input)
  return p ? `${p.day} ${shortMonths[p.month - 1]} ${p.year} at ${zonedClock(input)}` : ''
}

/** A piece of a plain-text body: text, or a link the reader can press (the reference's mailBodySegments). */
export type MailBodySegment = { type: 'text'; text: string } | { type: 'link'; text: string; href: string }

/** Splits a plain-text body into text and http(s) or mailto links; trailing punctuation stays text. */
export function mailTextSegments(value: string): MailBodySegment[] {
  const text = value.replace(/\r\n?/g, '\n')
  const segments: MailBodySegment[] = []
  let offset = 0
  for (const match of text.matchAll(/(?:https?:\/\/|mailto:)[^\s<>"[\]]+/gi)) {
    const start = match.index!
    const raw = match[0].replace(/[.,;:!?)]+$/, '')
    if (!mailLinkUrl(raw)) continue
    if (start > offset) segments.push({ type: 'text', text: text.slice(offset, start) })
    segments.push({ type: 'link', text: raw.length > 100 ? raw.slice(0, 97) + '…' : raw, href: raw })
    offset = start + raw.length
  }
  if (offset < text.length) segments.push({ type: 'text', text: text.slice(offset) })
  return segments
}

/** An http(s) or mailto URL a message may link to, or null (credentials, spaces, other schemes). */
export function mailLinkUrl(href: string) {
  if (href.length > 8192 || !/^(?:https?:\/\/|mailto:)/i.test(href) || /[\s\p{Cc}]/u.test(href)) return null
  try {
    const url = new URL(href)
    return url.username || url.password ? null : url
  } catch {
    return null
  }
}

/** The recipients and subject of a mailto link, as the reference's mailtoDraft reads it. */
export function mailtoDraft(href: string): { to: string[]; subject: string } | null {
  if (!/^mailto:/i.test(href)) return null
  try {
    const [path = '', search = ''] = href.slice(7).split('?')
    const fields = new URLSearchParams(search.replaceAll('+', '%2B'))
    const clean = (text: string) => text.replace(/\p{Cc}/gu, ' ').trim()
    const to = [decodeURIComponent(path), fields.get('to') ?? ''].flatMap(part => clean(part).split(',')).map(part => part.trim()).filter(Boolean)
    return { to, subject: clean(fields.get('subject') ?? '') }
  } catch {
    return null
  }
}


const systemKeywords = new Set(['junk', 'notjunk', 'nonjunk'])

/**
 * Server keywords worth showing, the reference's previewKeywords: keywords that start with `$`
 * ($Forwarded, $NotJunk) and the junk-filter keywords are set by mail software, not by people.
 */
export function serverKeywordLabels(keywords: readonly string[]) {
  return keywords.filter(keyword => !keyword.startsWith('$') && !systemKeywords.has(keyword.toLowerCase()))
}
