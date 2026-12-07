import { aiSettings } from '../../lib/ai'
import { retryFailedWork } from '../../lib/work-retry'
export default defineEventHandler(async () => {
  if (!(await aiSettings()).enabled) {
    throw createError({ statusCode: 409, message: 'Turn on AI tagging in Settings → AI tagging first.' })
  }
  return { retried: await retryFailedWork('classify') }
})
