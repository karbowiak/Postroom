import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { contactPatchSchema, updateContact } from '../../lib/contacts-write'
export default defineEventHandler(async event => {
  rateLimit(event, 'contacts-write', 120, 60_000)
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  const patch = validateInput(contactPatchSchema, await readBody(event))
  return { contact: await updateContact(id, patch) }
})
