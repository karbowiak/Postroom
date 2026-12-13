// Contact helpers over the contract's types, ported from the Nuxt reference (shared/contact-fields.ts,
// app/utils/contact-format.ts, app/utils/people.ts and the list logic of ContactsView.vue).
// Pure functions only: no Intl beyond a guarded time-zone lookup, so they behave the same on every host.
import type { Schemas } from '../api/client'
import { months } from './format'
import { osmSearchUrl } from './places'
import { pad2, zonedClock, zonedParts } from './time'

export type DavObject = Schemas['DavObject']
/** A row of GET /api/contacts: the object with its photo metadata. */
export type ContactListEntry = Schemas['DavContactListEntry']
export type AddressBook = Schemas['DavCollection']
export type ContactDetail = Schemas['DavContactDetail']
export type ContactInput = Partial<Schemas['DavContactInput']>
export type DavContactField = Schemas['DavContactField']

/** One editable property, with the optional parts of the contract's field filled in. */
export type ContactField = { id?: string | null; name: string; types: string[]; pref: boolean; label: string; value: string[] }

/** A directory entry: what the list endpoint's summary says about a contact. */
export type ContactEntry = {
  id: number
  addressBookId: number
  addressBook: string
  name: string
  organization: string
  emails: string[]
  phones: string[]
  /** An embedded photo the cached photo route serves, and its version (the route caches by it). */
  hasPhoto: boolean
  photoVersion: string | null
}

export function contactEntry(object: ContactListEntry): ContactEntry {
  const fields = object.summary.fields
  const contact = fields.kind === 'contact' ? fields : null
  return {
    id: object.id,
    addressBookId: object.collection_id,
    addressBook: object.collection_name,
    name: object.summary.title ?? '',
    organization: contact?.organization ?? '',
    emails: contact?.emails ?? [],
    phones: contact?.phones ?? [],
    hasPhoto: object.hasPhoto ?? false,
    photoVersion: object.photoVersion ?? null,
  }
}

export function normalizeField(field: DavContactField): ContactField {
  return { id: field.id, name: field.name, types: field.types ?? [], pref: field.pref ?? false, label: field.label ?? '', value: [...field.value] }
}

// ── Field catalogue (shared/contact-fields.ts) ───────────────────────────────

export type FieldShape = 'text' | 'uri' | 'list' | 'structured'
export type FieldSection = 'contact' | 'address' | 'online' | 'work' | 'personal' | 'dates' | 'notes' | 'custom'

export type FieldSpec = {
  label: string
  /** A Lucide icon name; features map it to an asset. */
  icon: string
  shape: FieldShape
  multiple?: boolean
  types?: string[]
  parts?: string[]
  input?: 'email' | 'tel' | 'url' | 'date' | 'textarea' | 'gender'
  placeholder?: string
  section: FieldSection
}

export const contactFields: Record<string, FieldSpec> = {
  n: { label: 'Name', icon: 'user-round', shape: 'structured', parts: ['Last name', 'First name', 'Middle names', 'Prefix', 'Suffix'], section: 'personal' },
  nickname: { label: 'Nickname', icon: 'smile', shape: 'list', section: 'personal', placeholder: 'Bear' },
  'x-phonetic-first-name': { label: 'Phonetic first name', icon: 'audio-lines', shape: 'text', section: 'personal' },
  'x-phonetic-last-name': { label: 'Phonetic last name', icon: 'audio-lines', shape: 'text', section: 'personal' },
  email: { label: 'Email', icon: 'at-sign', shape: 'uri', multiple: true, types: ['home', 'work', 'other'], input: 'email', placeholder: 'name@example.com', section: 'contact' },
  tel: {
    label: 'Phone', icon: 'phone', shape: 'uri', multiple: true,
    types: ['cell', 'home', 'work', 'main', 'voice', 'text', 'fax', 'pager', 'car', 'video', 'other'],
    input: 'tel', placeholder: '+45 12 34 56 78', section: 'contact',
  },
  adr: {
    label: 'Address', icon: 'map-pin', shape: 'structured', multiple: true, types: ['home', 'work', 'other'],
    parts: ['PO box', 'Extended address', 'Street', 'City', 'Region', 'Postal code', 'Country'], section: 'address',
  },
  org: { label: 'Company', icon: 'building-2', shape: 'structured', parts: ['Company', 'Department'], section: 'work' },
  title: { label: 'Title', icon: 'badge', shape: 'text', section: 'work', placeholder: 'Engineer' },
  role: { label: 'Role', icon: 'briefcase', shape: 'text', section: 'work' },
  'x-managersname': { label: 'Manager', icon: 'user-cog', shape: 'text', section: 'work' },
  url: { label: 'Website', icon: 'globe', shape: 'uri', multiple: true, types: ['home', 'work', 'blog', 'other'], input: 'url', placeholder: 'https://', section: 'online' },
  'x-socialprofile': {
    label: 'Social profile', icon: 'at-sign', shape: 'uri', multiple: true,
    types: ['mastodon', 'bluesky', 'linkedin', 'github', 'instagram', 'facebook', 'twitter', 'youtube', 'tiktok', 'other'],
    placeholder: 'https:// or a handle', section: 'online',
  },
  impp: { label: 'Instant messaging', icon: 'message-circle', shape: 'uri', multiple: true, types: ['home', 'work', 'other'], placeholder: 'xmpp:name@example.com', section: 'online' },
  cloud: { label: 'Federated Cloud ID', icon: 'cloud', shape: 'uri', multiple: true, placeholder: 'name@cloud.example.com', section: 'online' },
  bday: { label: 'Birthday', icon: 'cake', shape: 'uri', input: 'date', section: 'dates' },
  anniversary: { label: 'Anniversary', icon: 'heart', shape: 'uri', input: 'date', section: 'dates' },
  'x-anniversary': { label: 'Anniversary', icon: 'heart', shape: 'uri', input: 'date', section: 'dates' },
  deathdate: { label: 'Date of death', icon: 'flower', shape: 'uri', input: 'date', section: 'dates' },
  gender: { label: 'Gender', icon: 'venus-and-mars', shape: 'structured', parts: ['Sex', 'Identity'], input: 'gender', section: 'personal' },
  related: {
    label: 'Related person', icon: 'users-round', shape: 'text', multiple: true,
    types: ['spouse', 'partner', 'child', 'parent', 'sibling', 'friend', 'colleague', 'manager', 'assistant', 'relative', 'emergency', 'other'],
    section: 'personal',
  },
  tz: { label: 'Time zone', icon: 'clock', shape: 'uri', placeholder: 'Europe/Copenhagen', section: 'personal' },
  lang: { label: 'Language', icon: 'languages', shape: 'uri', multiple: true, placeholder: 'da', section: 'personal' },
  geo: { label: 'Location', icon: 'locate', shape: 'uri', placeholder: 'geo:55.676,12.568', section: 'address' },
  categories: { label: 'Groups', icon: 'tags', shape: 'list', section: 'personal' },
  note: { label: 'Notes', icon: 'sticky-note', shape: 'text', input: 'textarea', section: 'notes' },
}

/** Any other X- property is a custom field, labelled by its X-ABLabel. */
export const customField: FieldSpec = { label: 'Custom field', icon: 'text-cursor-input', shape: 'text', multiple: true, section: 'custom' }
/** The property name Postroom writes for new custom fields. */
export const CUSTOM_PROPERTY = 'x-postroom-field'

const internalProperties = new Set([
  'x-abadr', 'x-abshowas', 'x-abuid', 'x-ablabel', 'x-imagetype', 'x-imagehash', 'x-addressbookserver-kind',
  'x-addressbookserver-member', 'x-apple-subadministrativearea', 'x-apple-sublocality',
  'x-ms-ol-default-postal-address', 'x-evolution-file-as', 'x-evolution-blog-url',
])

export function fieldSpec(name: string): FieldSpec | null {
  if (name in contactFields) return contactFields[name]!
  return name.startsWith('x-') && !internalProperties.has(name) ? customField : null
}

export const genderOptions = [
  { value: 'F', label: 'Female' },
  { value: 'M', label: 'Male' },
  { value: 'O', label: 'Other' },
  { value: 'N', label: 'None or not applicable' },
  { value: 'U', label: 'Unknown' },
]

// ── Formatting (app/utils/contact-format.ts) ─────────────────────────────────

const typeNames: Record<string, string> = {
  cell: 'Mobile', voice: 'Voice', text: 'Text', fax: 'Fax', pager: 'Pager', car: 'Car', video: 'Video', main: 'Main',
  home: 'Home', work: 'Work', other: 'Other', internet: '', x400: '', blog: 'Blog', linkedin: 'LinkedIn',
  github: 'GitHub', youtube: 'YouTube', tiktok: 'TikTok',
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
  const types = field.types.filter(type => !(type === 'voice' && field.types.length > 1))
  return types.map(typeLabel).filter(Boolean).join(' · ')
}

/** Street, then postal code and city, then region and country, one per line. */
export function formatAddress(parts: string[]) {
  const [box = '', extended = '', street = '', city = '', region = '', code = '', country = ''] = parts.map(part => part.trim())
  return [
    [street, extended].filter(Boolean).join(', '),
    box && `PO box ${box}`,
    [code, city].filter(Boolean).join(' '),
    [region, country].filter(Boolean).join(', '),
  ].filter(Boolean)
}

export function mapLink(parts: string[]) {
  return osmSearchUrl(formatAddress(parts).join(', '))
}

const socialBases: Record<string, string> = {
  twitter: 'https://x.com/', x: 'https://x.com/', instagram: 'https://instagram.com/', github: 'https://github.com/',
  facebook: 'https://facebook.com/', linkedin: 'https://linkedin.com/in/', tiktok: 'https://tiktok.com/@',
  youtube: 'https://youtube.com/@', bluesky: 'https://bsky.app/profile/',
}

/** A link for a website or social profile value, or null when it cannot be one safely. */
export function profileLink(value: string, network = '') {
  const trimmed = value.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const mastodon = trimmed.match(/^@?([\w.]+)@([\w.-]+\.\w+)$/)
  if (mastodon && (network === 'mastodon' || !socialBases[network])) return `https://${mastodon[2]}/@${mastodon[1]}`
  const base = socialBases[network.toLowerCase()]
  if (base && /^@?[\w.-]+$/.test(trimmed)) return base + trimmed.replace(/^@/, '')
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(trimmed)) return `https://${trimmed}`
  return null
}

export function displayHost(value: string) {
  return value.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')
}


export type DateDescription = { label: string; detail: string; days?: number; turning?: number | null; year?: number | null }

/**
 * `1990-01-02` or yearless `--01-02` as a day, with the age or years since and the next anniversary.
 * Days count in UTC from `now`, the workspace clock.
 */
export function describeDate(value: string, now: number): DateDescription {
  const full = value.match(/^(\d{4})-?(\d{2})-?(\d{2})$/)
  const yearless = value.match(/^--(\d{2})-?(\d{2})$/)
  if (!full && !yearless) return { label: value, detail: '' }
  const year = full ? Number(full[1]) : null
  const month = Number(full ? full[2] : yearless![1])
  const day = Number(full ? full[3] : yearless![2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return { label: value, detail: '' }
  const label = `${day} ${months[month - 1]}${year ? ' ' + year : ''}`
  // "Today" is the display zone's date (data/time.ts), as every other date in the app.
  const today = zonedParts(now)
  if (!today) return { label, detail: '' }
  const start = Date.UTC(today.year, today.month - 1, today.day)
  let nextYear = today.year
  let next = Date.UTC(nextYear, month - 1, day)
  if (next < start) next = Date.UTC(++nextYear, month - 1, day)
  const days = Math.round((next - start) / 86_400_000)
  const turning = year ? nextYear - year : null
  const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`
  return { label, detail: turning === null ? when : `${turning} ${when}`, days, turning, year }
}

export function genderLabel(value: string[]) {
  const [sex = '', identity = ''] = value
  const known = genderOptions.find(option => option.value === sex.toUpperCase())?.label
  return [known && sex.toUpperCase() !== 'U' ? known : '', identity].filter(Boolean).join(' · ') || 'Unknown'
}

/** The current time in an IANA zone or a UTC offset, or '' when the value is neither (or the host has no zone data). */
export function localTime(zone: string, now: number) {
  const offset = zone.match(/^([+-])(\d{2}):?(\d{2})$/)
  if (offset) {
    const minutes = (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]))
    const shifted = new Date(now + minutes * 60_000)
    return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`
  }
  try {
    return zonedClock(now, zone)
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

/** Danish numbers in pairs ("+45 12 34 56 78"); other numbers as saved. */
export function formatPhone(value: string) {
  const compact = value.replace(/[\s().-]/g, '')
  const danish = /^(?:\+45|0045)?(\d{8})$/.exec(compact)
  if (danish) {
    const pairs = danish[1]!.match(/\d{2}/g)!.join(' ')
    return compact.length > 8 ? `+45 ${pairs}` : pairs
  }
  return value.trim()
}

/** A field's label in the detail pane: the vCard name's label, or the field's own for related, profiles and custom fields. */
export function fieldLabel(field: ContactField) {
  if (field.name === 'org') return 'Company'
  if (field.name === 'n') return 'Full name'
  if (field.name === 'related') return field.label || field.types.map(typeLabel).join(' · ') || 'Related'
  if (field.name === 'x-socialprofile') return field.label || field.types.map(typeLabel).join(' · ') || 'Profile'
  if (fieldSpec(field.name)?.section === 'custom') return field.label || field.name.replace(/^x-/, '')
  return fieldSpec(field.name)?.label || field.name
}

/** A personal field as one line: the structured name in reading order, the gender's label, else the field's text. */
export function personalText(field: ContactField) {
  if (field.name === 'n') {
    const [family = '', given = '', middle = '', prefix = '', suffix = ''] = field.value
    return [prefix, given, middle, family, suffix].filter(Boolean).join(' ')
  }
  if (field.name === 'gender') return genderLabel(field.value)
  return fieldText(field)
}

/** Where an online field opens: an IM address with a known scheme or a profile link; null for cloud IDs. */
export function onlineHref(field: ContactField) {
  const value = field.value[0] || ''
  if (field.name === 'impp') return /^(xmpp|sip|skype|matrix|irc|aim|msnim|ymsgr):/i.test(value) ? value : null
  if (field.name === 'cloud') return null
  return profileLink(value, field.types[0] || '')
}

// ── The directory (ContactsView.vue) ─────────────────────────────────────────

export function displayName(contact: Pick<ContactEntry, 'name' | 'organization' | 'emails' | 'phones'>) {
  return contact.name.trim() || contact.organization || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
}

export function contactSubtitle(contact: ContactEntry) {
  if (contact.name && contact.organization) return contact.organization
  return contact.emails[0] || (contact.phones[0] && formatPhone(contact.phones[0])) || contact.addressBook
}

export function letterOf(contact: ContactEntry) {
  const first = displayName(contact).normalize('NFD').replace(/[\u0300-\u036f]/g, '').charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}

const collate = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** Contacts in a book (or all), matching every word of the filter, sorted by display name. */
export function filterContacts(all: ContactEntry[], filter: string, book: number | null) {
  const terms = filter.toLowerCase().split(/\s+/).filter(Boolean)
  return all
    .filter(contact => book === null || contact.addressBookId === book)
    .filter(contact => {
      const haystack = [contact.name, contact.organization, ...contact.emails, ...contact.phones].join(' ').toLowerCase()
      return terms.every(term => haystack.includes(term))
    })
    .sort((a, b) => {
      const x = collate(displayName(a))
      const y = collate(displayName(b))
      return x < y ? -1 : x > y ? 1 : 0
    })
}

/** Sorted contacts under their first letter, `#` last. */
export function groupByLetter(contacts: ContactEntry[]) {
  const map = new Map<string, ContactEntry[]>()
  for (const contact of contacts) {
    const letter = letterOf(contact)
    if (!map.has(letter)) map.set(letter, [])
    map.get(letter)!.push(contact)
  }
  return [...map.entries()].sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a < b ? -1 : a > b ? 1 : 0))
}

// ── The editor (ContactDialog.vue) ───────────────────────────────────────────

/** Sizes of the structured values the identity block edits directly. */
export const fieldShapes: Record<string, number> = { n: 5, org: 2, adr: 7, gender: 2 }

/** The name a card shows when it has no display name of its own: the person, the company or the email. */
export function composedName(fields: ContactField[]) {
  const value = (name: string) => fields.find(item => item.name === name)?.value || []
  const [family = '', given = '', middle = '', prefix = '', suffix = ''] = value('n')
  const person = [prefix, given, middle, family, suffix].map(part => part.trim()).filter(Boolean).join(' ')
  return person || value('org')[0]?.trim() || value('email')[0]?.trim() || ''
}

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const blankField = (field: ContactField) => field.value.every(part => !part.trim())
