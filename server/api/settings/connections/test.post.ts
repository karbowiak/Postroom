import { nextcloudSettingsSchema, testNextcloud } from '../../../lib/connections'
import { safeError } from '../../../lib/db'
export default defineEventHandler(async event => {
  const input = validateInput(nextcloudSettingsSchema, await readBody(event))
  try {
    return { ok: true, ...(await testNextcloud(input)) }
  } catch (error) {
    throw createError({ statusCode: 400, message: safeError(error) })
  }
})
