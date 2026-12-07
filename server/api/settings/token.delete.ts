import { requireSession } from '../../lib/auth'
import { revokePersonalToken } from '../../lib/personal-token'

export default defineEventHandler(async event => revokePersonalToken((await requireSession(event)).accountId))
