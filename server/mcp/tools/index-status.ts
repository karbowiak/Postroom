import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { status } from '../../lib/status'
import { toolResult as result } from '../../lib/mcp-results'
const hints = toolHints('mail.read')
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
