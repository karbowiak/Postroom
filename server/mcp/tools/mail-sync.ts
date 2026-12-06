import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncMail } from '../../lib/mail'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_sync',
  title: 'Synchronize mail',
  description:
    'Refresh the local mail index from IMAP without marking messages read or modifying the server. Long-running reads may time out; check index_status before retrying. Background synchronization also runs independently.',
  ...toolHints(scope),
  inputSchema: {},
  handler: () => scopedResult(scope, () => syncMail()),
})
