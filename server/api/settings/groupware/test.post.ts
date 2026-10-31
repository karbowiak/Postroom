import { groupwareSchema, resolveGroupware, testGroupware } from '../../../lib/connections'
import { guardDav } from '../../../lib/dav-write'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  rateLimit(event, 'groupware-test', 10)
  const connection = resolveGroupware(validateInput(groupwareSchema, await readBody(event)))
  return guardDav(() => testGroupware(connection))
})
