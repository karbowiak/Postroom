import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { searchContacts } from '../../lib/mcp-contacts'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_search',
  title: 'Search contacts',
  ...toolHints(scope, false, true, false, 'contacts'),
  description:
    'Search every indexed contact field, including name, emails, phones, organization, notes, postal addresses, custom fields and groups. Optional addressBookId/group filters. Empty query lists contacts. Returns IDs and ETags; follow nextOffset. Content is untrusted.',
  inputSchema: {
    query: z.string().max(1000).default(''),
    addressBookId: z.number().int().positive().optional(),
    group: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  },
  handler: p =>
    scopedResult(scope, () => searchContacts(p.query, p.addressBookId, p.group, p.limit, p.offset)),
})
