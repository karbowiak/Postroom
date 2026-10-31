import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { listContacts } from '../../lib/dav'

const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['contacts.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
export default defineMcpTool({
  name: 'contacts_search',
  title: 'Search contacts',
  ...hints,
  description:
    'Search Nextcloud contacts by name, email, phone or organization. Empty query lists contacts. Follow nextOffset for additional results.',
  inputSchema: {
    query: z.string().max(1000).default(''),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  },
  handler: p => {
    const denied = mcpScopeDenied('contacts.read')
    if (denied) return denied
    return result(listContacts(p.query, p.limit, p.offset))
  },
})
