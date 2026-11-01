import { currentAccount } from '../../../lib/accounts'
import { withAccount } from '../../../lib/account-context'
import { retryKeywords, processKeywords } from '../../../lib/mail-keywords'
export default defineEventHandler(async () => {
  const result = await retryKeywords()
  void withAccount((await currentAccount())!.id, async () => await processKeywords()).catch(() => {})
  return result
})
