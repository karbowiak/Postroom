// Contacts state: queries and actions over the API, created once per workspace. The counterpart of
// the reference's ContactsView directory query, useContactEditing and useContactCard.
import { computed, signal } from 'nsh'
import { contactEntry, filterContacts, groupByLetter } from '../data/contacts'
import type { ContactDetail, ContactEntry, ContactInput, ContactListEntry, DavObject } from '../data/contacts'
import type { Schemas } from '../api/client'
import type { WorkspaceCore } from './core'
import { errorMessage } from '../api/errors'

/** The contract caps a page at 200; the directory is small enough to hold in full, so filtering is instant. */
const pageSize = 200


export function createContactsState(core: WorkspaceCore) {
  const { api, queries, route, navigate, toasts } = core

  /** The directory loads while Contacts is on screen, not at launch: it can be many pages. */
  const onContacts = () => route().view === 'contacts'
  const books = queries.query(() => onContacts() ? ['contacts', 'books'] : false, () => api.get('/api/address-books'))
  const directory = queries.query(() => onContacts() ? ['contacts', 'directory'] : false, async () => {
    const all: ContactListEntry[] = []
    let after: number | undefined
    for (let page = 0; page < 50; page++) {
      const { data: rows, headers } = await api.withHeaders.get('/api/contacts', { query: { limit: pageSize, ...(after === undefined ? {} : { afterId: after }) } })
      all.push(...rows)
      // The backend sends X-Next-After-Id when more contacts match, and leaves it out on the last page.
      const next = headers['x-next-after-id']
      if (next === undefined) break
      after = Number(next)
    }
    return all
  })

  const all = computed(() => (directory.data() ?? []).map(contactEntry))
  /** The address book being browsed, by id; null for all of them. */
  const book = signal<number | null>(null)
  const filter = signal('')
  const filtered = computed(() => filterContacts(all(), filter(), book()))
  const groups = computed(() => groupByLetter(filtered()))
  /** Address books with the number of people in each. */
  const bookList = computed(() => {
    const counts = new Map<number, number>()
    for (const contact of all()) counts.set(contact.addressBookId, (counts.get(contact.addressBookId) ?? 0) + 1)
    return (books.data() ?? []).map(item => ({ ...item, count: counts.get(item.id) ?? 0 }))
  })

  /** The open contact's id, from the route (`/contacts/<id>`). */
  const activeId = computed(() => {
    const current = route()
    const id = current.view === 'contacts' && current.entityId ? Number(current.entityId) : NaN
    return Number.isInteger(id) && id > 0 ? id : null
  })
  /** The full card behind the open entry, fetched when it opens and refreshed after every write. */
  const card = queries.query(() => activeId() === null ? false : ['contacts', 'card', activeId()],
    key => api.get('/api/contacts/{id}', { params: { id: key[2] as number } }))
  /** The open entry: from the directory, or from its card when the directory does not have it yet. */
  const active = computed<ContactEntry | null>(() => {
    const id = activeId()
    if (id === null) return null
    const entry = all().find(contact => contact.id === id)
    if (entry) return entry
    const detail = card.data()
    return detail?.id === id ? detailEntry(detail) : null
  })

  function open(id: number) {
    navigate({ view: 'contacts', entityId: String(id) })
  }
  function close() {
    navigate({ view: 'contacts' })
  }

  /** The editor: closed, a new contact (`id: null`) or the contact with `id`. */
  const editor = signal<{ id: number | null } | null>(null)

  const saving = queries.mutation(
    (input: { body: ContactInput; id?: number }) => input.id
      ? api.patch('/api/contacts/{id}', { params: { id: input.id }, body: input.body as Schemas['DavContactInput'] })
      : api.post('/api/contacts', { body: input.body as Schemas['DavContactInput'] }),
    { invalidates: () => [['contacts']] },
  )
  const removing = queries.mutation((id: number) => api.delete('/api/contacts/{id}', { params: { id } }), { invalidates: () => [['contacts']] })

  /** Creates (no id) or updates a contact. Returns the saved card, or null after a toast says why not. */
  async function save(body: ContactInput, id?: number): Promise<ContactDetail | null> {
    try {
      const saved = await saving.run({ body, id })
      toasts.notify({ title: id ? 'Contact updated' : 'Contact created', tone: 'success', ...(saved.warning ? { description: saved.warning } : {}) })
      return saved.contact
    } catch (error) {
      toasts.notify({ title: errorMessage(error, 'Could not save the contact.'), tone: 'error' })
      return null
    }
  }

  async function remove(id: number) {
    try {
      await removing.run(id)
      toasts.notify({ title: 'Contact deleted', tone: 'success' })
      if (activeId() === id) close()
      return true
    } catch (error) {
      toasts.notify({ title: errorMessage(error, 'Could not delete the contact.'), tone: 'error' })
      return false
    }
  }

  /** The contact that has this email address, for the mail reader's sender card. */
  async function lookup(email: string) {
    return (await api.get('/api/contacts/lookup', { query: { email } })).contact ?? null
  }

  return {
    books, directory, all, book, filter, filtered, groups, bookList,
    activeId, active, card, open, close,
    editor, saving, removing, save, remove, lookup,
  }
}

function detailEntry(detail: ContactDetail): ContactEntry {
  return {
    id: detail.id, addressBookId: detail.addressBookId, addressBook: detail.addressBook, name: detail.displayName,
    organization: detail.fields.find(field => field.name === 'org')?.value.filter(Boolean).join(', ') ?? '',
    emails: detail.emails, phones: detail.phones, hasPhoto: detail.hasPhoto, photoVersion: null,
  }
}

export type ContactsState = ReturnType<typeof createContactsState>
