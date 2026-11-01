import { defineTask } from 'nitropack/runtime'
import { databaseReady } from '../../lib/database-ready'
import { scheduleDueJobs } from '../../lib/background-jobs'
export default defineTask({
  meta: { name: 'queue:schedule', description: 'Queue background work that is due for each account' },
  async run() {
    await databaseReady
    return { result: await scheduleDueJobs() }
  },
})
