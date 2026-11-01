import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { contactGroups } from '../../lib/mcp-contacts'
export default defineMcpTool({
  name: 'contacts_groups',
  title: 'List contact groups',
  description:
    'List vCard CATEGORIES groups and indexed membership counts, optionally within one address book. These are contact groups, not Nextcloud account authorization groups.',
  ...toolHints('contacts.read', false, true, false),
  inputSchema: { addressBookId: objectId.optional() },
  handler: async p => await scopedResult('contacts.read', async () => await contactGroups(p.addressBookId)),
})
