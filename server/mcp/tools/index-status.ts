import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { status } from '../../lib/status'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
export default defineMcpTool({
  name: 'index_status',
  title: 'Check index status',
  ...hints,
  description:
    'Inspect local index coverage, source freshness, sync runs/errors and local embedding queue progress. Check this before claiming a search covers the entire account.',
  inputSchema: {},
  handler: async () => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    return result(await status())
  },
})
