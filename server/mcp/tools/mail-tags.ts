import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { listTags, serverKeywords } from '../../lib/tags'
export default defineMcpTool({
  name: 'mail_tags',
  title: 'List mail tags and bundles',
  description:
    'List local tags with IDs, descriptions, bundle membership, accepted counts and AI suggestion counts, plus raw IMAP keywords. Use tagId, serverKeyword or review with mail_search. Local annotations survive IMAP moves and reindexing when Message-ID and content match.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
  inputSchema: {},
  handler: async () => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    const data = { tags: await listTags(), serverKeywords: await serverKeywords() }
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data }
  },
})
