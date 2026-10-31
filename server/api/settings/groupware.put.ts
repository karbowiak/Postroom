import { runAccountTask } from '../../lib/account-tasks'
import { groupwareSchema, resolveGroupware, saveGroupware, testGroupware } from '../../lib/connections'
import { guardDav } from '../../lib/dav-write'
import { rateLimit } from '../../lib/auth'
import { groupwareFingerprint, assertGroupwareCurrent } from '../../lib/groupware-config'
export default defineEventHandler(async event => {
  rateLimit(event, 'groupware-test', 10)
  const connection = resolveGroupware(validateInput(groupwareSchema, await readBody(event)))
  const fingerprint = groupwareFingerprint()
  await guardDav(() => testGroupware(connection))
  assertGroupwareCurrent(fingerprint)
  const result = saveGroupware(connection)
  event.waitUntil(runAccountTask('sync:dav'))
  return result
})
