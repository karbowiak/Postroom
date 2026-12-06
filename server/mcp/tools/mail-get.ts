import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { getMail } from '../../lib/search'
import { toolResult as result } from '../../lib/mcp-results'
const hints = toolHints('mail.read')
export default defineMcpTool({
  name: 'mail_get',
  title: 'Read mail',
  ...hints,
  description:
    'Read a locally indexed email by ID. Returns plain text, headers, folder, flags and attachment metadata. Follow nextOffset until null for long messages. Does not mark mail as read.',
  inputSchema: {
    id: z.number().int().positive(),
    offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1).max(40000).default(20000),
  },
  handler: async ({ id, offset, length }) => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    return result(await getMail(id, offset, length))
  },
})
