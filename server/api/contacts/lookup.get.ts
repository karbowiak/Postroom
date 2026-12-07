import { z } from 'zod'
import { contactByEmail } from '../../lib/dav'
export default defineEventHandler(async event => {
  const { email } = validateInput(z.object({ email: z.email().max(320) }), getQuery(event))
  return { contact: await contactByEmail(email) }
})
