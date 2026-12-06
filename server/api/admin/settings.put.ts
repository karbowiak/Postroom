import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { setSignupMode } from '../../lib/users'
export default defineEventHandler(async event => {
  const { signup } = validateInput(z.object({ signup: z.enum(['invite', 'open']) }), await readBody(event))
  await setSignupMode(signup, (await currentAccount())!.id)
  return { signup }
})
