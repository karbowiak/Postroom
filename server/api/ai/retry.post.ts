import { aiSettings } from '../../lib/ai'
import { retryFailedWork } from '../../lib/work-retry'
export default defineEventHandler(async () => {
  if (!(await aiSettings()).enabled) {
    throw createError({ statusCode: 409, message: 'Enable AI classification in Settings first.' })
  }
  return { retried: await retryFailedWork('classify') }
})
