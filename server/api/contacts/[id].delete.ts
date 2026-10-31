import { z } from 'zod'
import { rateLimit } from '../../lib/auth'
import { deleteContact } from '../../lib/contacts-write'
export default defineEventHandler(async event => {
  rateLimit(event, 'contacts-write', 120, 60_000)
  const id = validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id'))
  return deleteContact(id)
})
