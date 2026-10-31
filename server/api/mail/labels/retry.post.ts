import { currentAccount } from '../../../lib/accounts'
import { withAccount } from '../../../lib/account-context'
import { retryKeywords, processKeywords } from '../../../lib/mail-keywords'
export default defineEventHandler(() => {
  const result = retryKeywords()
  void withAccount(currentAccount()!.id, () => processKeywords()).catch(() => {})
  return result
})
