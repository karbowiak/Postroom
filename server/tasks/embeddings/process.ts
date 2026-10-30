import { forTaskAccounts } from '../../lib/accounts'
import { defineTask } from 'nitropack/runtime'
import { processEmbeddings } from '../../lib/embeddings'
export default defineTask({
  meta: { name: 'embeddings:process', description: 'Drain a batch of durable local Ollama embedding jobs' },
  async run() {
    return { result: await forTaskAccounts(processEmbeddings) }
  },
})
