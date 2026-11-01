import { currentAccount } from '../../../lib/accounts'
import { passkeyRegistrationOptions } from '../../../lib/passkeys'
import { accountProfile } from '../../../lib/users'
export default defineEventHandler(async () => {
  const account = (await currentAccount())!
  return await passkeyRegistrationOptions({ ...account, name: (await accountProfile(account.id)).name })
})
