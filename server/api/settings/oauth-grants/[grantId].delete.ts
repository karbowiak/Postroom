import { z } from 'zod'
import { requireSession } from '../../../lib/auth'
import { revokeOAuthGrant } from '../../../lib/oauth-grants'

export default defineEventHandler(async event => {
  const { accountId } = await requireSession(event)
  const grantId = validateInput(z.uuid(), getRouterParam(event, 'grantId'))
  return await revokeOAuthGrant(accountId, grantId)
})
