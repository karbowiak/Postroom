import { renderSVG } from 'uqr'
import { currentAccount } from '../../../lib/accounts'
import { beginTotp } from '../../../lib/users'
export default defineEventHandler(async () => {
  const account = (await currentAccount())!
  const { secret, uri } = await beginTotp(account.id, account.email)
  return { secret, uri, qr: renderSVG(uri, { border: 1 }) }
})
