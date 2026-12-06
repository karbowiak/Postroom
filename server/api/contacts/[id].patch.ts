import { rateLimit } from '../../lib/auth'
import { contactPatchSchema, updateContact } from '../../lib/contacts-write'
export default defineEventHandler(async event => {
  await rateLimit(event, 'contacts-write', 120, 60000)
  const id = positiveIntegerParam(event)
  const patch = validateInput(contactPatchSchema, await readBody(event))
  return { contact: await updateContact(id, patch) }
})
