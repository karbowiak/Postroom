import { z } from 'zod'
import { currentAccount } from '../../lib/accounts'
import { recordAudit } from '../../lib/audit'
import { setSignupMode } from '../../lib/users'
export default defineEventHandler(async event => {
  const { signup } = validateInput(z.object({ signup: z.enum(['invite', 'open']) }), await readBody(event))
  await setSignupMode(signup)
  await recordAudit(
    (await currentAccount())!.id,
    'signup.change',
    null,
    signup === 'open' ? 'Open sign-up' : 'Invite only',
  )
  return { signup }
})
