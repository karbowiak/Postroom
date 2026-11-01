import { rateLimit } from '../../lib/auth'
import { contactCreateSchema, createContact } from '../../lib/contacts-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'contacts-write', 120, 60000)
  const body = validateInput(contactCreateSchema, await readBody(event))
  return { contact: await createContact(body) }
})
