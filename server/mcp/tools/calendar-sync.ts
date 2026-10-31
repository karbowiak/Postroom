import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncDav } from '../../lib/dav'
export default defineMcpTool({
  name: 'calendar_sync',
  title: 'Synchronize Nextcloud calendars',
  description:
    'Refresh the local Nextcloud DAV cache before searching recently changed data. Reads calendars/address books from Nextcloud without modifying them. Returns sync metadata; inspect errors before claiming complete results.',
  ...toolHints('calendar.read'),
  inputSchema: {},
  handler: () => scopedResult('calendar.read', () => syncDav()),
})
