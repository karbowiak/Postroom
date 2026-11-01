import { rateLimit } from '../../../lib/auth'
import { aiConnectionSchema, saveAIConnection } from '../../../lib/ai-provider'
import { safeError } from '../../../lib/db'
export default defineEventHandler(async event => {
  await rateLimit(event, 'ai-connection', 20, 60000)
  const input = validateInput(aiConnectionSchema, await readBody(event))
  try {
    return await saveAIConnection(input)
  } catch (error) {
    if (
      (
        error as {
          statusCode?: number
        }
      ).statusCode
    ) {
      throw error
    }
    throw createError({ statusCode: 400, message: safeError(error) })
  }
})
