import { currentAccount } from '../../../lib/accounts'
import { endSessions } from '../../../lib/browser-sessions'
export default defineEventHandler(async event => {
  const ended = await endSessions((await currentAccount())!.id, { id: getRouterParam(event, 'id')! })
  if (!ended) throw createError({ statusCode: 404, message: 'That session has already ended.' })
  return { ended }
})
