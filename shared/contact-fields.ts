// The contact properties Postroom shows and edits, after the set Nextcloud Contacts offers. Shared by the
// server (how each property is encoded) and the app (labels, icons, type choices). Plain data only.

/** How a property's value is laid out in the vCard. */
export type FieldShape =
  | 'text' // one escaped text value
  | 'uri' // one value written as-is (URLs, IM handles, phone numbers, dates)
  | 'list' // comma-separated items (NICKNAME, CATEGORIES)
  | 'structured' // semicolon-separated components (N, ADR, ORG, GENDER)

export type FieldSpec = {
  label: string
  icon: string
  shape: FieldShape
  /** May appear more than once. */
  multiple?: boolean
  /** TYPE values offered in the editor; anything else the card carries is kept and shown too. */
  types?: string[]
  /** Component names for structured values, in vCard order. */
  parts?: string[]
  /** How the editor and card present the value. */
  input?: 'email' | 'tel' | 'url' | 'date' | 'textarea' | 'gender'
  placeholder?: string
  /** Which card section shows it. */
  section: 'contact' | 'address' | 'online' | 'work' | 'personal' | 'dates' | 'notes' | 'custom'
}

export const contactFields = {
  n: {
    label: 'Name',
    icon: 'i-lucide-user-round',
    shape: 'structured',
    parts: ['Last name', 'First name', 'Middle names', 'Prefix', 'Suffix'],
    section: 'personal',
  },
  nickname: {
    label: 'Nickname',
    icon: 'i-lucide-smile',
    shape: 'list',
    section: 'personal',
    placeholder: 'Bear',
  },
  'x-phonetic-first-name': {
    label: 'Phonetic first name',
    icon: 'i-lucide-audio-lines',
    shape: 'text',
    section: 'personal',
  },
  'x-phonetic-last-name': {
    label: 'Phonetic last name',
    icon: 'i-lucide-audio-lines',
    shape: 'text',
    section: 'personal',
  },
  email: {
    label: 'Email',
    icon: 'i-lucide-at-sign',
    shape: 'uri',
    multiple: true,
    types: ['home', 'work', 'other'],
    input: 'email',
    placeholder: 'name@example.com',
    section: 'contact',
  },
  tel: {
    label: 'Phone',
    icon: 'i-lucide-phone',
    shape: 'uri',
    multiple: true,
    types: ['cell', 'home', 'work', 'main', 'voice', 'text', 'fax', 'pager', 'car', 'video', 'other'],
    input: 'tel',
    placeholder: '+45 12 34 56 78',
    section: 'contact',
  },
  adr: {
    label: 'Address',
    icon: 'i-lucide-map-pin',
    shape: 'structured',
    multiple: true,
    types: ['home', 'work', 'other'],
    parts: ['PO box', 'Extended address', 'Street', 'City', 'Region', 'Postal code', 'Country'],
    section: 'address',
  },
  org: {
    label: 'Company',
    icon: 'i-lucide-building-2',
    shape: 'structured',
    parts: ['Company', 'Department'],
    section: 'work',
  },
  title: { label: 'Title', icon: 'i-lucide-badge', shape: 'text', section: 'work', placeholder: 'Engineer' },
  role: { label: 'Role', icon: 'i-lucide-briefcase', shape: 'text', section: 'work' },
  'x-managersname': { label: 'Manager', icon: 'i-lucide-user-cog', shape: 'text', section: 'work' },
  url: {
    label: 'Website',
    icon: 'i-lucide-globe',
    shape: 'uri',
    multiple: true,
    types: ['home', 'work', 'blog', 'other'],
    input: 'url',
    placeholder: 'https://',
    section: 'online',
  },
  'x-socialprofile': {
    label: 'Social profile',
    icon: 'i-lucide-at-sign',
    shape: 'uri',
    multiple: true,
    types: [
      'mastodon',
      'bluesky',
      'linkedin',
      'github',
      'instagram',
      'facebook',
      'twitter',
      'youtube',
      'tiktok',
      'other',
    ],
    placeholder: 'https:// or a handle',
    section: 'online',
  },
  impp: {
    label: 'Instant messaging',
    icon: 'i-lucide-message-circle',
    shape: 'uri',
    multiple: true,
    types: ['home', 'work', 'other'],
    placeholder: 'xmpp:name@example.com',
    section: 'online',
  },
  cloud: {
    label: 'Federated Cloud ID',
    icon: 'i-lucide-cloud',
    shape: 'uri',
    multiple: true,
    placeholder: 'name@cloud.example.com',
    section: 'online',
  },
  bday: { label: 'Birthday', icon: 'i-lucide-cake', shape: 'uri', input: 'date', section: 'dates' },
  anniversary: {
    label: 'Anniversary',
    icon: 'i-lucide-heart',
    shape: 'uri',
    input: 'date',
    section: 'dates',
  },
  'x-anniversary': {
    label: 'Anniversary',
    icon: 'i-lucide-heart',
    shape: 'uri',
    input: 'date',
    section: 'dates',
  },
  deathdate: {
    label: 'Date of death',
    icon: 'i-lucide-flower',
    shape: 'uri',
    input: 'date',
    section: 'dates',
  },
  gender: {
    label: 'Gender',
    icon: 'i-lucide-venus-and-mars',
    shape: 'structured',
    parts: ['Sex', 'Identity'],
    input: 'gender',
    section: 'personal',
  },
  related: {
    label: 'Related person',
    icon: 'i-lucide-users-round',
    shape: 'text',
    multiple: true,
    types: [
      'spouse',
      'partner',
      'child',
      'parent',
      'sibling',
      'friend',
      'colleague',
      'manager',
      'assistant',
      'relative',
      'emergency',
      'other',
    ],
    section: 'personal',
  },
  tz: {
    label: 'Time zone',
    icon: 'i-lucide-clock',
    shape: 'uri',
    placeholder: 'Europe/Copenhagen',
    section: 'personal',
  },
  lang: {
    label: 'Language',
    icon: 'i-lucide-languages',
    shape: 'uri',
    multiple: true,
    placeholder: 'da',
    section: 'personal',
  },
  geo: {
    label: 'Location',
    icon: 'i-lucide-locate',
    shape: 'uri',
    placeholder: 'geo:55.676,12.568',
    section: 'address',
  },
  categories: { label: 'Groups', icon: 'i-lucide-tags', shape: 'list', section: 'personal' },
  note: { label: 'Notes', icon: 'i-lucide-sticky-note', shape: 'text', input: 'textarea', section: 'notes' },
} satisfies Record<string, FieldSpec>

/** Any other X- property is a custom field, labelled by its X-ABLabel (Apple and Nextcloud style). */
export const customField: FieldSpec = {
  label: 'Custom field',
  icon: 'i-lucide-text-cursor-input',
  shape: 'text',
  multiple: true,
  section: 'custom',
}
/** The property name Postroom writes for new custom fields. */
export const CUSTOM_PROPERTY = 'x-postroom-field'

/**
 * Bookkeeping properties that address book apps write for themselves (Apple, Nextcloud, Outlook,
 * Evolution). They are not information about the person, so they are not shown as custom fields;
 * like every property Postroom does not edit, they stay unchanged on the server.
 */
const internalProperties = new Set([
  'x-abadr',
  'x-abshowas',
  'x-abuid',
  'x-ablabel',
  'x-imagetype',
  'x-imagehash',
  'x-addressbookserver-kind',
  'x-addressbookserver-member',
  'x-apple-subadministrativearea',
  'x-apple-sublocality',
  'x-ms-ol-default-postal-address',
  'x-evolution-file-as',
  'x-evolution-blog-url',
])

export function fieldSpec(name: string): FieldSpec | null {
  if (name in contactFields) return contactFields[name as keyof typeof contactFields]
  return name.startsWith('x-') && !internalProperties.has(name) ? customField : null
}

/** One editable property. `id` ties it back to the line it came from; new ones have no id. */
export type ContactField = {
  id?: string
  name: string
  types: string[]
  pref: boolean
  label: string
  value: string[]
}

export const genderOptions = [
  { value: 'F', label: 'Female' },
  { value: 'M', label: 'Male' },
  { value: 'O', label: 'Other' },
  { value: 'N', label: 'None or not applicable' },
  { value: 'U', label: 'Unknown' },
]
