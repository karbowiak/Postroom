import { shortMonth, weekdays, zonedParts } from './time'

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function mailSender(value = '') {
  const address = value.match(/<([^<>]+)>/)
  const name = (address ? value.slice(0, address.index) : value)
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replace(/\\"/g, '"')
  return {
    name: name || address?.[1] || 'Unknown sender',
    email: address?.[1] || (value.includes('@') ? value.trim() : ''),
  }
}

/** The names in an address list, such as "Adam, Ann <ann@example.test>", split outside quotes. */
export function mailRecipientNames(value = '') {
  const parts = value.match(/(?:"(?:[^"\\]|\\.)*"|<[^<>]*>|[^,"<])+/g) ?? []
  return parts
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => mailSender(part).name)
}

/**
 * The other party of a list row: the sender, or in Sent the recipients, as other mail clients
 * show them.
 */
export function mailParty(row: { sender?: string; recipients?: string | null }, sent = false) {
  if (!sent) return mailSender(row.sender).name
  const names = mailRecipientNames(row.recipients ?? '')
  return names.length ? `To: ${names.join(', ')}` : 'No recipients'
}

/** The confirmation after Send: "Sending to Adam", "Sending to Adam and Ann", "Sending to Adam and 2 more". */
export function mailSendingTitle(recipients: string) {
  const names = mailRecipientNames(recipients)
  if (!names.length) return 'Sending your message'
  if (names.length > 2) return `Sending to ${names[0]} and ${names.length - 1} more`
  return `Sending to ${names.join(' and ')}`
}

// Display cleanup never changes the cached body or searchable content.
export function mailPreview(value = '') {
  return value
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? match
      const point = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point)
        : ''
    })
    .replace(/!\[[^\]]*\]\(https?:\/\/[^)\s]*(?:\)|$)/g, '')
    .replace(/\[([^\]]*)\]\(https?:\/\/[^)\s]*(?:\)|$)/g, '$1')
    .replace(/\[?https?:\/\/[^\s\]]+\]?/g, '')
    .replace(/[\p{Cf}\u034f\u2800\u3164]/gu, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?:\?\s*){8,}/g, ' ')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Junk-filter keywords that some clients and servers set without the `$` prefix.
const systemKeywords = new Set(['junk', 'notjunk', 'nonjunk'])

/**
 * Server keywords worth naming in the preview line. Keywords that start with `$` ($NotJunk, $Forwarded,
 * $hasnoattachment, …) and the junk-filter keywords without it are set by mail software, not by people.
 */
export function previewKeywords(keywords: readonly string[]) {
  return keywords.filter(keyword => !keyword.startsWith('$') && !systemKeywords.has(keyword.toLowerCase()))
}

function daySerial(parts: NonNullable<ReturnType<typeof zonedParts>>) {
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86400_000
}

export function mailListDate(value: string, referenceTime: number) {
  const p = zonedParts(value)
  const now = zonedParts(referenceTime)
  if (!p || !now) return 'Unknown date'
  const serial = daySerial(p)
  const age = daySerial(now) - serial
  if (age === 0) return p.clock
  if (age === 1) return 'Yesterday'
  if (age > 1 && age < 7) return weekdays[new Date(serial * 86400_000).getUTCDay()]!.slice(0, 3)
  return `${Number(p.day)} ${shortMonth(p.month)}${p.year === now.year ? '' : ` ${p.year}`}`
}
export function mailHeaderDate(value: string) {
  const p = zonedParts(value)
  return p ? `${Number(p.day)} ${shortMonth(p.month)} ${p.year} at ${p.clock}` : 'Unknown date'
}

export type MailBodySegment =
  { type: 'text'; text: string } | { type: 'link'; text: string; href: string; image: boolean }
export function mailBodySegments(value: string): MailBodySegment[] {
  const text = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cf}\u034f\u2800\u3164]/gu, '')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
  const segments: MailBodySegment[] = []
  let offset = 0
  for (const match of text.matchAll(/(?:https?:\/\/|mailto:)[^\s<>"[\]]+/gi)) {
    const start = match.index!
    const raw = match[0].replace(/[.,;)]+$/, '')
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.username || url.password) continue
    if (start > offset) segments.push({ type: 'text', text: text.slice(offset, start) })
    let label = raw
    if (raw.length > 100) {
      const path = url.pathname === '/' ? '' : url.pathname
      label = url.host + (path.length > 52 ? path.slice(0, 49) + '…' : path)
    }
    segments.push({
      type: 'link',
      text: label,
      href: url.href,
      image: /\.(?:png|jpe?g|gif|webp|svg)$/i.test(url.pathname),
    })
    offset = start + raw.length
  }
  if (offset < text.length) segments.push({ type: 'text', text: text.slice(offset) })
  return segments
}
