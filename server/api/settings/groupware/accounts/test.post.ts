import { z } from 'zod'
import { groupwareAccountSchema, testGroupwareAccount } from '../../../../lib/connections'
import { guardDav } from '../../../../lib/dav-write'
import { rateLimit } from '../../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'groupware-test', 10)
  const { id, ...input } = validateInput(
    groupwareAccountSchema.extend({ id: z.number().int().positive().optional() }),
    await readBody(event),
  )
  return (await guardDav(async () => await testGroupwareAccount(input, id))).result
})
