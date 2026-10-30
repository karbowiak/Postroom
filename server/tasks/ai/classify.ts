import { forTaskAccounts } from '../../lib/accounts'
import { defineTask } from 'nitropack/runtime'
import { processClassifications } from '../../lib/ai'
export default defineTask({
  meta: {
    name: 'ai:classify',
    description: 'Classify mail through local Ollama with a durable review queue',
  },
  async run() {
    return { result: await forTaskAccounts(processClassifications) }
  },
})
