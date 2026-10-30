import { forTaskAccounts } from '../../lib/accounts'
import { defineTask } from 'nitropack/runtime'
import { syncMail } from '../../lib/mail'
export default defineTask({
  meta: { name: 'sync:mail', description: 'Incrementally index IMAP mailboxes (read-only)' },
  async run() {
    return { result: await forTaskAccounts(syncMail) }
  },
})
