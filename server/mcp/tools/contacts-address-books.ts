import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davCollections } from '../../lib/mcp-dav'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_address_books',
  title: 'List address books',
  description:
    'List all locally indexed address books and counts. Use contacts_capabilities for the actual server permissions; system and shared address books may be read-only.',
  ...toolHints(scope, false, true, false),
  inputSchema: {},
  handler: () => scopedResult(scope, () => davCollections('contacts')),
})
