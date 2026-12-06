import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davPutSchema } from '../../lib/mcp-schemas'
import { putDavObject } from '../../lib/mcp-dav'

const scope = 'contacts.write'

export default defineMcpTool({
  name: 'contacts_object_put',
  title: 'Import or replace a full vCard object',
  description:
    'For creation, omitting collectionId uses your saved default address book. ' +
    'Losslessly create/replace one vCard 3.0/4.0, including arbitrary standard/custom fields, groups, members, photos and keys. For replacement provide id and current etag, preserving UID. Inline photos are supported; Postroom does not fetch remote photo URLs.',
  ...toolHints(scope, true, false, false),
  inputSchema: davPutSchema,
  handler: p => scopedResult(scope, () => putDavObject('contacts', p)),
})
