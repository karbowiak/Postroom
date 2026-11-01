import { embeddingCorpus, embeddingPace, embeddingSettings } from '../../lib/embedding-config'
import { queueStatus } from '../../lib/queue'
export default defineEventHandler(async () => ({
  settings: await embeddingSettings(),
  queue: await queueStatus(),
  corpus: await embeddingCorpus(),
  pace: await embeddingPace(),
}))
