import { forTaskAccounts } from '../../lib/accounts'
import { defineTask } from 'nitropack/runtime'
import { syncDav } from '../../lib/dav'
export default defineTask({
  meta: { name: 'sync:dav', description: 'Index Nextcloud calendars and address books' },
  async run() {
    return { result: await forTaskAccounts(syncDav) }
  },
})
