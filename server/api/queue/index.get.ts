import { currentAccount } from '../../lib/accounts'
import { accountQueue } from '../../lib/job-queue'
export default defineEventHandler(async () => await accountQueue((await currentAccount())!.id))
