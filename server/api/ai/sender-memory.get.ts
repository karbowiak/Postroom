import { aiSettings } from '../../lib/ai'
import { learnedSenders } from '../../lib/sender-memory'
export default defineEventHandler(async () => ({
  senders: await learnedSenders((await aiSettings()).senderMemoryMin),
}))
