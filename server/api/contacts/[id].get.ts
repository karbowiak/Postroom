import { contactCard } from '../../lib/dav'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const contact = await contactCard(id)
  if (!contact) throw createError({ statusCode: 404, message: 'Contact not found' })
  return contact
})
