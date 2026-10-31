import { forTaskAccounts } from '../../lib/accounts'
import { processOutbox } from '../../lib/mail-compose'
import { defineTask } from 'nitropack/runtime'
export default defineTask({
  meta: {
    name: 'mail:outbox',
    description: 'Submit queued mail and reconcile Sent copies without retrying uncertain sends',
  },
  async run() {
    return { result: await forTaskAccounts(processOutbox) }
  },
})
