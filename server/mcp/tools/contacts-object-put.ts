import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davPutSchema } from '../../lib/mcp-schemas'
import { putDavObject } from '../../lib/mcp-dav'

export default defineMcpTool({
  name: 'contacts_object_put',
  title: 'Import or replace a full vCard object',
  description:
    'Losslessly create/replace one vCard 3.0/4.0, including arbitrary standard/custom fields, groups, members, photos and keys. For create provide collectionId; for replacement provide id and current etag, preserving UID. Inline photos are supported; Postroom does not fetch remote photo URLs.',
  ...toolHints('contacts.write', true, false, false),
  inputSchema: davPutSchema,
  handler: p => scopedResult('contacts.write', () => putDavObject('contacts', p)),
})
