import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { deleteDavObject } from '../../lib/mcp-dav'
export default defineMcpTool({
  name: 'contacts_delete',
  title: 'Delete a contact',
  description:
    'Delete one contact from its CardDAV address book with its current ETag. This can be permanent; obtain explicit approval for the exact contact. A stale ETag is rejected.',
  ...toolHints('contacts.write', true, true, false),
  inputSchema: { id: objectId, etag },
  handler: async p =>
    await scopedResult('contacts.write', async () => await deleteDavObject('contacts', p.id, p.etag)),
})
