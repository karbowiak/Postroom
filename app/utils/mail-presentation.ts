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

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function dateParts(value: string | number) {
  const date = new Date(value)
  if (!Number.isFinite(+date)) return null
  const p = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]))
  return {
    year: p.year!,
    month: p.month!,
    day: p.day!,
    hour: p.hour!,
    minute: p.minute!,
    serial: Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86400_000,
  }
}
export function mailListDate(value: string, referenceTime: number) {
  const p = dateParts(value)
  const now = dateParts(referenceTime)
  if (!p || !now) return 'Unknown date'
  const age = now.serial - p.serial
  if (age === 0) return `${p.hour}:${p.minute}`
  if (age === 1) return 'Yesterday'
  if (age > 1 && age < 7) return weekdays[new Date(p.serial * 86400_000).getUTCDay()]!
  return `${Number(p.day)} ${months[Number(p.month) - 1]}${p.year === now.year ? '' : ` ${p.year}`}`
}
export function mailListDateDetail(value: string, referenceTime: number) {
  const p = dateParts(value)
  const now = dateParts(referenceTime)
  if (!p || !now) return ''
  const age = now.serial - p.serial
  const date = `${Number(p.day)} ${months[Number(p.month) - 1]}`
  const time = `${p.hour}:${p.minute}`
  if (age === 0) return date
  return age > 0 && age < 7 ? `${date} · ${time}` : time
}
export function mailHeaderDate(value: string) {
  const p = dateParts(value)
  return p
    ? `${Number(p.day)} ${months[Number(p.month) - 1]} ${p.year} at ${p.hour}:${p.minute}`
    : 'Unknown date'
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
  for (const match of text.matchAll(/https?:\/\/[^\s<>"[\]]+/g)) {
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
