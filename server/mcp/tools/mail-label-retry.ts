import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { retryKeywords } from '../../lib/mail-keywords'
export default defineMcpTool({
  name: 'mail_label_retry',
  title: 'Retry failed IMAP label mirroring',
  description:
    'Requeue failed durable IMAP label changes. Does not classify mail or modify label decisions; background workers reconcile them to Stalwart.',
  ...toolHints('mail.write', false, true, false),
  inputSchema: {},
  handler: async () => await scopedResult('mail.write', async () => await retryKeywords()),
})
