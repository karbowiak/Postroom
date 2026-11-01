import { z } from 'zod'
import { currentAccount } from '../../../../lib/accounts'
import { createResetLink } from '../../../../lib/password-resets'
export default defineEventHandler(async event => {
  const { clearTwoStep } = validateInput(
    z.object({ clearTwoStep: z.boolean().default(false) }),
    (await readBody(event)) || {},
  )
  return await createResetLink((await currentAccount())!.id, getRouterParam(event, 'id')!, clearTwoStep)
})
