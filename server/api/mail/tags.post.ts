import { currentAccount } from '../../lib/accounts'
import { withAccount } from '../../lib/account-context'
import { tagActionSchema, changeTags } from '../../lib/tags'
import { processKeywords } from '../../lib/mail-keywords'
export default defineEventHandler(async event => {
  const result = await changeTags(validateInput(tagActionSchema, await readBody(event)))
  void withAccount((await currentAccount())!.id, async () => await processKeywords()).catch(() => {})
  return result
})
