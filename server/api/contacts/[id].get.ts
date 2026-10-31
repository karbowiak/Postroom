import { z } from 'zod'
import { contactCard } from '../../lib/dav'
export default defineEventHandler(event => {
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const contact = contactCard(id)
  if (!contact) throw createError({ statusCode: 404, message: 'Contact not found' })
  return contact
})
