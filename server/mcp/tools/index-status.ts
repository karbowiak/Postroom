import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { status } from '../../lib/status'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'index_status',
  title: 'Check index status',
  ...toolHints(scope),
  description:
    'Inspect local index coverage, source freshness, sync runs/errors and local embedding queue progress. Check this before claiming a search covers the entire account.',
  inputSchema: {},
  handler: () => scopedResult(scope, () => status()),
})
