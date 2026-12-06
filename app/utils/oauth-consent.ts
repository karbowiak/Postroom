export type ConsentKind = 'read' | 'change' | 'send'
type ScopeText = { label: string; kind: ConsentKind; note?: string }

const scopeText: Record<string, ScopeText> = {
  'mail.read': { label: 'Read mail, drafts and message source', kind: 'read' },
  'mail.write': { label: 'Change read state, flags, labels, folders and drafts', kind: 'change' },
  'mail.send': {
    label: 'Send email to recipients and cancel queued sends',
    kind: 'send',
    note: 'The client can send mail as you.',
  },
  'calendar.read': { label: 'Read calendars and events', kind: 'read' },
  'calendar.write': {
    label: 'Create, change and delete calendars, events and tasks; invite attendees and share calendars',
    kind: 'change',
  },
  'contacts.read': { label: 'Read contacts', kind: 'read' },
  'contacts.write': {
    label: 'Create, change, delete and merge contacts; manage address books, groups and sharing',
    kind: 'change',
  },
}

const areas = [
  { area: 'Mail', icon: 'i-lucide-mail', scopes: ['mail.read', 'mail.write', 'mail.send'] },
  { area: 'Calendar', icon: 'i-lucide-calendar-days', scopes: ['calendar.read', 'calendar.write'] },
  { area: 'Contacts', icon: 'i-lucide-contact-round', scopes: ['contacts.read', 'contacts.write'] },
]

/** The requested permissions by area, reading first; an area the client did not ask for is left out. */
export function consentGroups(requested: readonly string[]) {
  const asked = new Set(requested)
  const known = new Set(areas.flatMap(area => area.scopes))
  const groups = areas
    .map(area => ({
      area: area.area,
      icon: area.icon,
      scopes: area.scopes.filter(id => asked.has(id)).map(id => ({ id, ...scopeText[id]! })),
    }))
    .filter(group => group.scopes.length)
  const other = requested.filter(id => !known.has(id))
  if (other.length) {
    groups.push({
      area: 'Other',
      icon: 'i-lucide-key-round',
      scopes: other.map(id => ({ id, label: id, kind: 'change' as const })),
    })
  }
  return groups
}

/** The client's address as a host name, such as chatgpt.com; the full address goes in the details. */
export function redirectHost(uri: string) {
  try {
    return new URL(uri).host
  } catch {
    return uri
  }
}
