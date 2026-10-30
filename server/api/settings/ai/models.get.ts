import { ollamaModels } from '../../../lib/ai'
import { safeError } from '../../../lib/db'
export default defineEventHandler(async () => {
  try {
    return { models: await ollamaModels(), error: null }
  } catch (error) {
    return { models: [], error: safeError(error) }
  }
})
