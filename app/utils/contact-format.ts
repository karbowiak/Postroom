import { type ContactField, fieldSpec, genderOptions } from '../../shared/contact-fields'

const typeNames: Record<string, string> = {
  cell: 'Mobile',
  voice: 'Voice',
  text: 'Text',
  fax: 'Fax',
  pager: 'Pager',
  car: 'Car',
  video: 'Video',
  main: 'Main',
  home: 'Home',
  work: 'Work',
  other: 'Other',
  internet: '',
  x400: '',
  blog: 'Blog',
  linkedin: 'LinkedIn',
  github: 'GitHub',
  youtube: 'YouTube',
  tiktok: 'TikTok',
}
/** A readable name for a TYPE value: `cell` is "Mobile", unknown ones are capitalised. */
export function typeLabel(type: string) {
  const known = typeNames[type.toLowerCase()]
  if (known !== undefined) return known
  return type.replace(/^x-/i, '').replace(/^\w/, char => char.toUpperCase())
}

/** What sits beside a value: its custom label, else its types, else nothing. */
export function fieldTag(field: ContactField) {
  if (field.label) return field.label
  // `voice` adds nothing next to `cell`, and `internet` is noise on email addresses.
  const types = field.types.filter(type => !(type === 'voice' && field.types.length > 1))
  return types.map(typeLabel).filter(Boolean).join(' · ')
}

/** Street, then postal code and city, then region and country, one per line. */
export function formatAddress(parts: string[]) {
  const [box = '', extended = '', street = '', city = '', region = '', code = '', country = ''] = parts.map(
    part => part.trim(),
  )
  return [
    [street, extended].filter(Boolean).join(', '),
    box && `PO box ${box}`,
    [code, city].filter(Boolean).join(' '),
    [region, country].filter(Boolean).join(', '),
  ].filter(Boolean)
}

export function mapLink(parts: string[]) {
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(formatAddress(parts).join(', '))}`
}

const socialBases: Record<string, string> = {
  twitter: 'https://x.com/',
  x: 'https://x.com/',
  instagram: 'https://instagram.com/',
  github: 'https://github.com/',
  facebook: 'https://facebook.com/',
  linkedin: 'https://linkedin.com/in/',
  tiktok: 'https://tiktok.com/@',
  youtube: 'https://youtube.com/@',
  bluesky: 'https://bsky.app/profile/',
}
/** A link for a website or social profile value, or null when it cannot be one safely. */
export function profileLink(value: string, network = '') {
  const trimmed = value.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const mastodon = trimmed.match(/^@?([\w.]+)@([\w.-]+\.\w+)$/)
  if (mastodon && (network === 'mastodon' || !socialBases[network])) {
    return `https://${mastodon[2]}/@${mastodon[1]}`
  }
  const base = socialBases[network.toLowerCase()]
  if (base && /^@?[\w.-]+$/.test(trimmed)) return base + trimmed.replace(/^@/, '')
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(trimmed)) return `https://${trimmed}`
  return null
}

export function displayHost(value: string) {
  return value.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')
}

/** `1990-01-02` or yearless `--01-02` as a day, with the age or years since and the next anniversary. */
export function describeDate(value: string, today = new Date()) {
  const full = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const yearless = value.match(/^--(\d{2})-(\d{2})$/)
  if (!full && !yearless) return { label: value, detail: '' }
  const year = full ? Number(full[1]) : null
  const month = Number(full ? full[2] : yearless![1])
  const day = Number(full ? full[3] : yearless![2])
  const label = new Date(Date.UTC(year ?? 2000, month - 1, day)).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    ...(year ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  })
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  let next = new Date(start.getFullYear(), month - 1, day)
  if (next < start) next = new Date(start.getFullYear() + 1, month - 1, day)
  const days = Math.round((+next - +start) / 86_400_000)
  const turning = year ? next.getFullYear() - year : null
  const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`
  return { label, detail: turning === null ? when : `${turning} ${when}`, days, turning, year }
}

export function genderLabel(value: string[]) {
  const [sex = '', identity = ''] = value
  const known = genderOptions.find(option => option.value === sex.toUpperCase())?.label
  return [known && sex.toUpperCase() !== 'U' ? known : '', identity].filter(Boolean).join(' · ') || 'Unknown'
}

/** The current time in an IANA zone or a UTC offset, or '' when the value is neither. */
export function localTime(zone: string, now = new Date()) {
  const offset = zone.match(/^([+-])(\d{2}):?(\d{2})$/)
  try {
    if (offset) {
      const minutes = (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]))
      const shifted = new Date(+now + minutes * 60_000)
      return shifted.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
    }
    return now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: zone })
  } catch {
    return ''
  }
}

/** A field's value as one line of text, for copying and simple display. */
export function fieldText(field: ContactField) {
  const spec = fieldSpec(field.name)
  if (field.name === 'adr') return formatAddress(field.value).join(', ')
  if (field.name === 'gender') return genderLabel(field.value)
  if (spec?.shape === 'structured') return field.value.filter(Boolean).join(', ')
  if (spec?.shape === 'list') return field.value.join(', ')
  return field.value[0] || ''
}

export function mailSearch(email: string) {
  return { path: '/mail/all', query: { q: email } }
}

/**
 * A phone number for display: Danish numbers in pairs ("+45 12 34 56 78", "12 34 56 78"); other
 * numbers as saved. The stored value is unchanged.
 */
export function formatPhone(value: string) {
  const compact = value.replace(/[\s().-]/g, '')
  const danish = /^(?:\+45|0045)?(\d{8})$/.exec(compact)
  if (danish) {
    const pairs = danish[1]!.match(/\d{2}/g)!.join(' ')
    return compact.length > 8 ? `+45 ${pairs}` : pairs
  }
  // Country codes vary in length, so other numbers keep the form they were saved in.
  return value.trim()
}
