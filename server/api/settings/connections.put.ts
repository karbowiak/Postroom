import { runAccountTask } from '../../lib/account-tasks'
import { nextcloudSettingsSchema, saveNextcloud, testNextcloud } from '../../lib/connections'
import { safeError } from '../../lib/db'
export default defineEventHandler(async event => {
  const input = validateInput(nextcloudSettingsSchema, await readBody(event))
  try {
    await testNextcloud(input)
  } catch (error) {
    throw createError({ statusCode: 400, message: safeError(error) })
  }
  const result = saveNextcloud(input)
  event.waitUntil(runAccountTask('sync:dav'))
  return result
})
