import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncDav } from '../../lib/dav'
export default defineMcpTool({
  name: 'contacts_sync',
  title: 'Synchronize Nextcloud contacts',
  description:
    'Refresh the local Nextcloud DAV cache before searching recently changed contacts. Reads address books/calendars without changing the server. Returns sync metadata; inspect errors before claiming complete results.',
  ...toolHints('contacts.read'),
  inputSchema: {},
  handler: () => scopedResult('contacts.read', () => syncDav()),
})
