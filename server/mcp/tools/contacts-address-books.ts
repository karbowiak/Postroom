import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davCollections } from '../../lib/mcp-dav'
export default defineMcpTool({
  name: 'contacts_address_books',
  title: 'List address books',
  description:
    'List all locally indexed address books and counts. Use contacts_capabilities for the actual server permissions; system and shared address books may be read-only.',
  ...toolHints('contacts.read', false, true, false),
  inputSchema: {},
  handler: async () => await scopedResult('contacts.read', async () => await davCollections('contacts')),
})
