import { forTaskAccounts } from '../../lib/accounts'
import { processKeywords } from '../../lib/mail-keywords'
import { defineTask } from 'nitropack/runtime'
export default defineTask({
  meta: { name: 'mail:keywords', description: 'Mirror accepted mail labels to IMAP keywords' },
  async run() {
    return { result: await forTaskAccounts(processKeywords) }
  },
})
