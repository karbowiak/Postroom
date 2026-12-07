import { requireSession } from '../../lib/auth'
import { listOAuthGrants } from '../../lib/oauth-grants'

export default defineEventHandler(async event => ({
  grants: await listOAuthGrants((await requireSession(event)).accountId),
}))
