import { addPresetAccount, presetAccountSchema } from '../../../lib/connected-accounts'
import { rateLimit } from '../../../lib/auth'
import { queueAccountJob } from '../../../lib/background-jobs'
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-connect', 10)
  const result = await addPresetAccount(validateInput(presetAccountSchema, await readBody(event)))
  await queueAccountJob('dav:sync')
  return result
})
