import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncDav } from '../../lib/dav'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_sync',
  title: 'Synchronize CardDAV contacts',
  description:
    'Refresh the local DAV cache before searching recently changed contacts. Reads configured address books/calendars without changing the server. Returns sync metadata; inspect errors before claiming complete results.',
  ...toolHints(scope),
  inputSchema: {},
  handler: () => scopedResult(scope, () => syncDav()),
})
