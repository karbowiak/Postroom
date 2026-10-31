import { embeddingCorpus, embeddingPace, embeddingSettings } from '../../lib/embedding-config'
import { queueStatus } from '../../lib/queue'
export default defineEventHandler(() => ({
  settings: embeddingSettings(),
  queue: queueStatus(),
  corpus: embeddingCorpus(),
  pace: embeddingPace(),
}))
