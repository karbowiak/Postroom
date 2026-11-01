import { aiUsageSummary } from '../../../lib/ai-usage'
export default defineEventHandler(async () => await aiUsageSummary())
