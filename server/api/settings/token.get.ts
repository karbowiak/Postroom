import { requireSession } from '../../lib/auth'
import { getPersonalToken } from '../../lib/personal-token'

export default defineEventHandler(async event => ({
  personalToken: await getPersonalToken((await requireSession(event)).accountId),
}))
