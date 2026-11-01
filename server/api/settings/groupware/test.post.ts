import { groupwareSchema, resolveGroupware, testGroupware } from '../../../lib/connections'
import { guardDav } from '../../../lib/dav-write'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'groupware-test', 10)
  const connection = await resolveGroupware(validateInput(groupwareSchema, await readBody(event)))
  return await guardDav(async () => await testGroupware(connection))
})
