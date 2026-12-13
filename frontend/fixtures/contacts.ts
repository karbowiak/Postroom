// Contacts fixtures: synthetic data in the contract's shapes and the routes that serve it.
// Every person is fictional or historical, every address on .example/.test domains.
import type { Schemas } from '../api/client'
import { composedName, contactFields, fieldSpec, normalizeField } from '../data/contacts'
import type { ContactField } from '../data/contacts'
import { FixtureError, respond } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'

type AddressBook = Schemas['DavCollection']
type ContactDetail = Schemas['DavContactDetail']
type DavObject = Schemas['DavObject']

/** A stored card: the editable properties plus the bookkeeping the contract reports. */
export interface StoredContact {
  id: number
  uid: string
  addressBookId: number
  /** The FN the user chose, or '' to compose one from the name, company or email. */
  displayName: string
  fields: ContactField[]
  photo?: string | null
  version: number
}

const f = (name: string, value: string | string[], types: string[] = [], extra: Partial<ContactField> = {}): ContactField =>
  ({ name, value: Array.isArray(value) ? value : [value], types, pref: false, label: '', ...extra })

const pad = (value: number) => String(value).padStart(2, '0')

export function seedContacts(now: number) {
  // One birthday nine days after the fixture clock, so the hero shows its countdown chip.
  const soon = new Date(now + 9 * 86_400_000)
  const books: AddressBook[] = [
    { id: 4, accountId: 12, accountLabel: 'Home cloud', nextcloudAccountId: 10, nextcloudAccountLabel: 'Home cloud', isDefault: true, name: 'Contacts', color: null, writable: true, lastSyncedAt: Math.floor(now / 1000) - 600, lastError: null },
    { id: 5, accountId: 12, accountLabel: 'Home cloud', nextcloudAccountId: 10, nextcloudAccountLabel: 'Home cloud', isDefault: false, name: 'Family', color: null, writable: true, lastSyncedAt: Math.floor(now / 1000) - 600, lastError: null },
  ]
  const person = (id: number, given: string, family: string, email: string, phone: string, org: string[], extra: ContactField[] = []): StoredContact => ({
    id, uid: `fixture-contact-${id}`, addressBookId: 4, displayName: `${given} ${family}`, version: 1,
    fields: [
      f('n', [family, given, '', '', '']),
      f('email', email, ['work']),
      f('tel', phone, ['cell']),
      ...(org.length ? [f('org', org)] : []),
      ...extra,
    ],
  })
  const contacts: StoredContact[] = [
    // One fully filled card, to show every section of the contact view and editor.
    {
      id: 101, uid: 'fixture-contact-101', addressBookId: 4, displayName: 'Ada Lovelace', version: 3,
      fields: [
        f('email', 'ada@example.test', ['work']),
        f('tel', '+44 20 7946 0000', ['cell']),
        f('org', ['Analytical Engines Ltd', 'Research']),
        f('n', ['Lovelace', 'Ada', 'King', 'Countess', '']),
        f('nickname', ['Ada']),
        f('title', 'Lead mathematician'),
        f('email', 'ada.home@example.test', ['home']),
        f('tel', '+44 20 7946 0001', ['work']),
        f('adr', ['', '', '12 St James Square', 'London', '', 'SW1Y 4JH', 'United Kingdom'], ['home']),
        f('url', 'https://ada.example.test'),
        f('x-socialprofile', 'ada@math.example.test', ['mastodon']),
        f('x-socialprofile', 'ada', ['github']),
        f('bday', `1815-${pad(soon.getUTCMonth() + 1)}-${pad(soon.getUTCDate())}`),
        f('anniversary', '1835-07-08'),
        f('related', 'William King', ['spouse']),
        f('categories', ['Friends', 'Science']),
        f('tz', 'Europe/London'),
        f('x-postroom-field', 'Difference engine', [], { label: 'Favourite machine' }),
        f('note', 'Met at the Babbage salon.\nPrefers letters to telegrams.'),
      ],
    },
    person(102, 'Grace', 'Hopper', 'grace@example.test', '+1 202 555 0100', ['US Navy'], [
      f('title', 'Rear admiral'),
      f('adr', ['', '', '1 Compiler Way', 'Arlington', 'VA', '22201', 'United States'], ['work']),
      f('bday', '1906-03-14'),
      f('categories', ['Science']),
      f('tz', 'America/New_York'),
    ]),
    person(103, 'Margaret', 'Hamilton', 'margaret@example.test', '+1 617 555 0199', ['MIT'], [
      f('title', 'Director of software engineering'),
      f('url', 'https://margaret.example.test', ['work']),
      f('bday', '--08-17'),
    ]),
    person(104, 'Alan', 'Turing', 'alan@example.test', '+44 161 496 0000', [], [
      f('adr', ['', '', '43 Adlington Road', 'Wilmslow', 'Cheshire', 'SK9 2BJ', 'United Kingdom'], ['home']),
      f('categories', ['Friends']),
      f('tz', 'Europe/London'),
      f('note', 'Chess by post, one move a week.'),
    ]),
    person(105, 'Linus', 'Torvalds', 'linus@example.test', '+1 503 555 0123', [], [
      f('url', 'https://kernel.example.test', ['blog']),
      f('x-socialprofile', 'linus', ['github']),
      f('tz', 'America/Los_Angeles'),
    ]),
    person(106, 'Barbara', 'Liskov', 'barbara@example.test', '+1 617 555 0144', ['MIT'], [
      f('email', 'b.liskov@lab.example', ['home']),
      f('anniversary', '2008-03-10'),
      f('categories', ['Science']),
    ]),
    // The fixture user's own card, by their Personal mailbox's address: the top bar's account menu.
    person(107, 'Alex', 'Morgan', 'alex@fieldnotes.example', '+45 20 55 01 07', ['Field Notes']),
  ]
  return { books, contacts, nextId: 200 }
}

const shownName = (contact: StoredContact) => contact.displayName.trim() || composedName(contact.fields) || 'Unnamed contact'
const values = (contact: StoredContact, name: string) => contact.fields.filter(field => field.name === name).map(field => field.value[0] ?? '').filter(Boolean)

function escape(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1')
}

/** A plain vCard 4.0 of the stored card, standing in for the provider's original document. */
function vcard(contact: StoredContact) {
  const lines = ['BEGIN:VCARD', 'VERSION:4.0', `UID:${contact.uid}`, `FN:${escape(shownName(contact))}`]
  let item = 0
  for (const field of contact.fields) {
    const spec = fieldSpec(field.name)
    const params = [
      ...(field.types.length ? [`TYPE=${field.types.join(',')}`] : []),
      ...(field.pref ? ['PREF=1'] : []),
    ]
    const value = spec?.shape === 'structured' ? field.value.map(escape).join(';')
      : spec?.shape === 'list' ? field.value.map(escape).join(',')
        : spec?.shape === 'uri' ? field.value[0] ?? '' : escape(field.value[0] ?? '')
    const group = field.label ? `item${++item}.` : ''
    lines.push(`${group}${field.name.toUpperCase()}${params.map(param => ';' + param).join('')}:${value}`)
    if (field.label) lines.push(`${group}X-ABLabel:${escape(field.label)}`)
  }
  lines.push('END:VCARD')
  return lines.join('\r\n')
}

function bookOf(store: FixtureStore, id: number) {
  const book = store.contacts.books.find(item => item.id === id)
  if (!book) throw new FixtureError(404, 'Address book not found')
  return book
}

function toObject(store: FixtureStore, contact: StoredContact): DavObject {
  return {
    id: contact.id,
    collection_id: contact.addressBookId,
    collection_name: bookOf(store, contact.addressBookId).name,
    etag: `"${contact.uid}-${contact.version}"`,
    summary: {
      title: shownName(contact),
      uid: contact.uid,
      fields: {
        kind: 'contact',
        emails: values(contact, 'email'),
        phones: values(contact, 'tel'),
        organization: contact.fields.find(field => field.name === 'org')?.value.filter(Boolean).join(', ') || null,
      },
    },
  }
}

function toDetail(store: FixtureStore, contact: StoredContact): ContactDetail {
  const object = toObject(store, contact)
  return {
    ...object,
    raw: vcard(contact),
    addressBook: object.collection_name,
    addressBookId: contact.addressBookId,
    displayName: shownName(contact),
    name: shownName(contact),
    emails: values(contact, 'email'),
    phones: values(contact, 'tel'),
    fields: contact.fields.map(field => ({ ...field })),
    hasPhoto: Boolean(contact.photo),
    version: String(contact.version),
  }
}

function find(store: FixtureStore, id: number) {
  const contact = store.contacts.contacts.find(item => item.id === Number(id))
  if (!contact) throw new FixtureError(404, 'Contact not found')
  return contact
}

/** Only properties the editor knows are accepted, as the backend keeps unknown ones out of writes. */
function cleanFields(fields: Schemas['DavContactField'][]) {
  return fields.map(normalizeField).filter(field => fieldSpec(field.name) && (field.name in contactFields || field.name.startsWith('x-')))
    .filter(field => field.value.some(part => part.trim()))
}

function writableBook(store: FixtureStore, id: number) {
  const book = bookOf(store, id)
  if (!book.writable) throw new FixtureError(403, 'This address book is read-only')
  return book
}

export function contactsRoutes(store: FixtureStore): Routes {
  const slice = store.contacts
  return {
    'GET /api/contacts': ({ query }) => {
      const terms = (query.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)
      const matches = [...slice.contacts]
        .sort((a, b) => a.id - b.id)
        .filter(contact => query.collectionId === undefined || contact.addressBookId === query.collectionId)
        .filter(contact => query.afterId === undefined || contact.id > query.afterId)
        .map(contact => ({ ...toObject(store, contact), hasPhoto: Boolean(contact.photo), photoVersion: contact.photo ? String(contact.version) : null,
          notePreview: values(contact, 'note')[0]?.split('\n')[0]?.slice(0, 120) ?? null }))
        .filter(object => {
          const fields = object.summary.fields
          const haystack = [object.summary.title, ...(fields.kind === 'contact' ? [fields.organization ?? '', ...fields.emails, ...fields.phones] : [])]
            .join(' ').toLowerCase()
          return terms.every(term => haystack.includes(term))
        })
      const offset = query.offset ?? 0
      const page = matches.slice(offset, offset + limit)
      // The cursor header appears only when more contacts match, as the backend sends it.
      return offset === 0 && matches.length > limit ? respond(page, { 'x-next-after-id': String(page[page.length - 1]!.id) }) : page
    },
    'GET /api/address-books': () => slice.books,
    'GET /api/contacts/lookup': ({ query }) => {
      const email = (query.email ?? '').trim().toLowerCase()
      const contact = slice.contacts.find(item => values(item, 'email').some(value => value.toLowerCase() === email))
      return { contact: contact ? { id: contact.id, name: shownName(contact) } : null }
    },
    'GET /api/contacts/{id}': ({ params }) => toDetail(store, find(store, params.id)),
    'GET /api/contacts/{id}/photo': ({ params }) => {
      const contact = find(store, params.id)
      if (!contact.photo) throw new FixtureError(404, 'This contact has no photo')
      return contact.photo as never
    },
    'POST /api/contacts': ({ body }) => {
      const bookId = body.addressBookId ?? slice.books.find(book => book.writable)?.id
      if (bookId === undefined) throw new FixtureError(409, 'There is no writable address book')
      writableBook(store, bookId)
      const fields = cleanFields(body.fields ?? [])
      const contact: StoredContact = {
        id: slice.nextId++, uid: `fixture-contact-new-${slice.nextId}`, addressBookId: bookId,
        displayName: (body.displayName ?? '').trim(), fields, ...(body.photo ? { photo: body.photo } : {}), version: 1,
      }
      if (!shownName(contact) || shownName(contact) === 'Unnamed contact') throw new FixtureError(422, 'Add a name, company or email.')
      slice.contacts.push(contact)
      return { contact: toDetail(store, contact), warning: null }
    },
    'PATCH /api/contacts/{id}': ({ params, body }) => {
      const contact = find(store, params.id)
      writableBook(store, contact.addressBookId)
      if (body.addressBookId != null && body.addressBookId !== contact.addressBookId) {
        writableBook(store, body.addressBookId)
        contact.addressBookId = body.addressBookId
      }
      if (body.fields != null) contact.fields = cleanFields(body.fields)
      if (body.displayName != null) contact.displayName = body.displayName.trim()
      if (body.photo !== undefined) contact.photo = body.photo || null
      contact.version++
      return { contact: toDetail(store, contact), warning: null }
    },
    'DELETE /api/contacts/{id}': ({ params }) => {
      const contact = find(store, params.id)
      writableBook(store, contact.addressBookId)
      slice.contacts = slice.contacts.filter(item => item !== contact)
      return { ok: true }
    },
  }
}
