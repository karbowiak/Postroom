import { z } from 'zod'
import { requireSession } from '../../lib/auth'
import { setMcpAccess } from '../../lib/mcp-access'

export default defineEventHandler(async event => {
  const { accountId } = await requireSession(event)
  const { enabled } = validateInput(z.strictObject({ enabled: z.boolean() }), await readBody(event))
  return await setMcpAccess(accountId, enabled)
})
