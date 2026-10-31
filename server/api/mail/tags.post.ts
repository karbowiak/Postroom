import { currentAccount } from '../../lib/accounts'
import { withAccount } from '../../lib/account-context'
import { tagActionSchema, changeTags } from '../../lib/tags'
import { processKeywords } from '../../lib/mail-keywords'
export default defineEventHandler(async event => {
  const result = changeTags(validateInput(tagActionSchema, await readBody(event)))
  void withAccount(currentAccount()!.id, () => processKeywords()).catch(() => {})
  return result
})
