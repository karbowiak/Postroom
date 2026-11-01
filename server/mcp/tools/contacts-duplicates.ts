import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, pagination } from '../../lib/mcp-schemas'
import { duplicateContacts } from '../../lib/mcp-contacts'
export default defineMcpTool({
  name: 'contacts_duplicates',
  title: 'Find possible duplicate contacts',
  description:
    'Find possible duplicates by normalized email or telephone number within an optional address book. Returns candidates only; do not merge automatically. Inspect contacts_get and contacts_merge_preview first.',
  ...toolHints('contacts.read', false, true, false),
  inputSchema: { addressBookId: objectId.optional(), ...pagination },
  handler: async p =>
    await scopedResult(
      'contacts.read',
      async () => await duplicateContacts(p.addressBookId, p.limit, p.offset),
    ),
})
