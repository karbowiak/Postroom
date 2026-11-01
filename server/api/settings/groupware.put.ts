import { runAccountTask } from '../../lib/account-tasks'
import { groupwareSchema, resolveGroupware, saveGroupware, testGroupware } from '../../lib/connections'
import { guardDav } from '../../lib/dav-write'
import { rateLimit } from '../../lib/auth'
import { groupwareFingerprint, assertGroupwareCurrent } from '../../lib/groupware-config'
export default defineEventHandler(async event => {
  await rateLimit(event, 'groupware-test', 10)
  const connection = await resolveGroupware(validateInput(groupwareSchema, await readBody(event)))
  const fingerprint = await groupwareFingerprint()
  await guardDav(async () => await testGroupware(connection))
  await assertGroupwareCurrent(fingerprint)
  const result = await saveGroupware(connection)
  event.waitUntil(runAccountTask('sync:dav'))
  return result
})
