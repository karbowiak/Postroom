import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, pagination } from '../../lib/mcp-schemas'
import { duplicateContacts } from '../../lib/mcp-contacts'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_duplicates',
  title: 'Find possible duplicate contacts',
  description:
    'Find possible duplicates by normalized email or telephone number within an optional address book. Returns candidates only; do not merge automatically. Inspect contacts_get and contacts_merge_preview first.',
  ...toolHints(scope, false, true, false),
  inputSchema: { addressBookId: objectId.optional(), ...pagination },
  handler: p => scopedResult(scope, () => duplicateContacts(p.addressBookId, p.limit, p.offset)),
})
