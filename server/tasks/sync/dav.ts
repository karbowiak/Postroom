import { forTaskAccounts } from '../../lib/accounts'
import { defineTask } from 'nitropack/runtime'
import { syncDav } from '../../lib/dav'
export default defineTask({
  meta: { name: 'sync:dav', description: 'Index groupware when each account’s sync interval is due' },
  async run() {
    return { result: await forTaskAccounts(async () => await syncDav({ scheduled: true })) }
  },
})
