import { z } from 'zod'
import { setSignupMode } from '../../lib/users'
export default defineEventHandler(async event => {
  const { signup } = validateInput(z.object({ signup: z.enum(['invite', 'open']) }), await readBody(event))
  await setSignupMode(signup)
  return { signup }
})
