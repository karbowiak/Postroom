import { rateLimit } from '../../lib/auth'
import { deleteContact } from '../../lib/contacts-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'contacts-write', 120, 60000)
  const id = positiveIntegerParam(event)
  return await deleteContact(id)
})
