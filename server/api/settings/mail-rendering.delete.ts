import { z } from 'zod'
import { setSenderAllowed } from '../../lib/mail-render/cache'
import { publishEvent } from '../../lib/events'
export default defineEventHandler(async event => {
  const { address } = validateInput(
    z.object({ address: z.string().min(1).max(254) }).strict(),
    await readBody(event),
  )
  await setSenderAllowed(address, false)
  await publishEvent('settings', { section: 'mail-rendering' })
  return { removed: true }
})
