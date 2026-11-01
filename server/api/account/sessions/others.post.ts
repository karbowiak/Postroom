import { currentAccount } from '../../../lib/accounts'
import { endSessions } from '../../../lib/browser-sessions'
export default defineEventHandler(async event => ({
  ended: await endSessions((await currentAccount())!.id, { keepHash: event.context.sessionHash as string }),
}))
