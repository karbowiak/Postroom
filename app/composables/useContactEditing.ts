import { useQuery, useQueryCache } from '@pinia/colada'
import type { ContactField } from '../../shared/contact-fields'
import { requestErrorMessage } from '~/utils/request-error'

export type Contact = {
  id: number
  addressBook: string
  addressBookId: number
  name: string
  emails: string[]
  phones: string[]
  organization: string
  note: string
  hasPhoto: boolean
  version: string
}
/** One contact with every property the editor understands. */
export type ContactCard = Contact & { displayName: string; fields: ContactField[] }
export type AddressBook = {
  id: number
  name: string
  accountId?: number | null
  accountLabel?: string | null
}
/**
 * What the editor sends. `displayName` '' composes one from the name; `fields` replaces the editable
 * properties; `photo` is a data URL, null to remove it, or absent to leave it alone.
 */
export type ContactDraft = {
  addressBookId?: number
  displayName?: string
  fields?: ContactField[]
  photo?: string | null
}

export function contactPhotoUrl(contact: Pick<Contact, 'id' | 'hasPhoto' | 'version'>) {
  return contact.hasPhoto
    ? `/api/contacts/${contact.id}/photo?v=${encodeURIComponent(contact.version)}`
    : undefined
}

/** Contact writes through the connected DAV provider. Every change refreshes the directory. */
export function useContactEditing() {
  const request = useRequestFetch()
  const cache = useQueryCache()
  const toast = useToast()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const accountId = session.value?.user?.accountId || ''
  const booksQuery = useQuery({
    key: [accountId, 'contacts-books'],
    query: () =>
      request<{ addressBooks: AddressBook[] }>('/api/contacts/address-books').then(
        response => response.addressBooks,
      ),
    staleTime: 60_000,
  })

  function failure(error: unknown, fallback: string) {
    toast.add({ title: requestErrorMessage(error, fallback), color: 'error', icon: 'i-lucide-circle-alert' })
  }
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ key: [accountId, 'contacts-directory'] }),
      cache.invalidateQueries({ key: [accountId, 'contacts-card'] }),
    ])

  async function save(draft: ContactDraft, id?: number): Promise<ContactCard | null> {
    try {
      const { contact } = id
        ? await $fetch<{ contact: ContactCard }>(`/api/contacts/${id}`, { method: 'PATCH', body: draft })
        : await $fetch<{ contact: ContactCard }>('/api/contacts', { method: 'POST', body: draft })
      await refresh()
      toast.add({ title: id ? 'Contact updated' : 'Contact created', icon: 'i-lucide-user-check' })
      return contact
    } catch (error) {
      failure(error, 'Could not save the contact.')
      return null
    }
  }

  async function remove(contact: Contact) {
    try {
      await $fetch(`/api/contacts/${contact.id}`, { method: 'DELETE' })
      await refresh()
      toast.add({ title: 'Contact deleted', icon: 'i-lucide-trash-2' })
      return true
    } catch (error) {
      failure(error, 'Could not delete the contact.')
      return false
    }
  }

  /** Moves a contact to another address book, possibly in another account; returns it there. */
  async function move(contact: Contact, book: { id: number; name: string }): Promise<ContactCard | null> {
    try {
      const { contact: moved } = await $fetch<{ contact: ContactCard }>(`/api/contacts/${contact.id}`, {
        method: 'PATCH',
        body: { addressBookId: book.id },
      })
      await refresh()
      toast.add({ title: `Moved to ${book.name}`, icon: 'i-lucide-user-check' })
      return moved
    } catch (error) {
      failure(error, 'Could not move the contact.')
      return null
    }
  }

  return { addressBooks: booksQuery.data, save, remove, move }
}

/** The full card behind a directory entry, fetched when it opens and refreshed after every write. */
export function useContactCard(id: Ref<number | undefined>) {
  const request = useRequestFetch()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const accountId = session.value?.user?.accountId || ''
  return useQuery({
    key: () => [accountId, 'contacts-card', id.value ?? 0],
    query: () => request<ContactCard>(`/api/contacts/${id.value}`),
    enabled: () => !!id.value,
    staleTime: 30_000,
  })
}
