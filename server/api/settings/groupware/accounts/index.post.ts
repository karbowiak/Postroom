import { groupwareAccountSchema, saveGroupwareAccount } from '../../../../lib/connections'
import { guardDav } from '../../../../lib/dav-write'
import { rateLimit } from '../../../../lib/auth'
import { queueAccountJob } from '../../../../lib/background-jobs'
/** Adds an account after proving its login; it syncs straight away. */
export default defineEventHandler(async event => {
  await rateLimit(event, 'groupware-test', 10)
  const input = validateInput(groupwareAccountSchema, await readBody(event))
  const account = await guardDav(async () => await saveGroupwareAccount(input))
  await queueAccountJob('dav:sync')
  return { id: account.id }
})
