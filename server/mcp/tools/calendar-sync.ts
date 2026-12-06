import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncDav } from '../../lib/dav'

const scope = 'calendar.read'

export default defineMcpTool({
  name: 'calendar_sync',
  title: 'Synchronize CalDAV calendars',
  description:
    'Refresh the local DAV cache from the configured groupware provider before searching recently changed data. Reads calendars/address books without modifying them. Returns sync metadata; inspect errors before claiming complete results.',
  ...toolHints(scope),
  inputSchema: {},
  handler: () => scopedResult(scope, () => syncDav()),
})
