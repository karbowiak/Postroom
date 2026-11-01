import { aiSettings, classificationStatus } from '../../lib/ai'
export default defineEventHandler(async () => ({
  settings: await aiSettings(),
  ...(await classificationStatus()),
}))
