import { currentAccount } from '../../../lib/accounts'
import { listSessions } from '../../../lib/browser-sessions'
export default defineEventHandler(
  async event => await listSessions((await currentAccount())!.id, event.context.sessionHash as string),
)
