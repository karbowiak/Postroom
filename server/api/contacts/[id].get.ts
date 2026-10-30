import { z } from 'zod'
import { listContacts } from '../../lib/dav'
export default defineEventHandler(event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const contact = listContacts('', Number.MAX_SAFE_INTEGER).contacts.find(contact => contact.id === id)
  if (!contact) throw createError({ statusCode: 404, message: 'Contact not found' })
  return contact
})
