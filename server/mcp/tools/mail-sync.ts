import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncMail } from '../../lib/mail'
export default defineMcpTool({
  name: 'mail_sync',
  title: 'Synchronize mail',
  description:
    'Refresh the local mail index from IMAP without marking messages read or modifying the server. Long-running reads may time out; check index_status before retrying. Background synchronization also runs independently.',
  ...toolHints('mail.read'),
  inputSchema: {},
  handler: async () => await scopedResult('mail.read', async () => await syncMail()),
})
