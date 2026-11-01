import { currentAccount } from '../../lib/accounts'
import { accountProfile } from '../../lib/users'
export default defineEventHandler(async () => await accountProfile((await currentAccount())!.id))
