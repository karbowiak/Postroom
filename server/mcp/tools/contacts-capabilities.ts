import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { davCapabilities } from '../../lib/dav-operations'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_capabilities',
  title: 'Discover contact provider capabilities',
  description:
    'Read live server DAV extensions, allowed methods, per-collection privileges, supported reports/components and sharing properties. Server ACLs govern shared/system collections. Missing DAV properties are disclosed in XML multistatus.',
  ...toolHints(scope, false, true, false),
  inputSchema: {
    collectionId: objectId.optional(),
    accountId: objectId.optional().describe('The groupware account, when several are connected.'),
  },
  handler: p => scopedResult(scope, () => davCapabilities('contacts', p.collectionId, p.accountId)),
})
