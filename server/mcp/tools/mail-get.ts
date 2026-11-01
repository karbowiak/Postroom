import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { getMail } from '../../lib/search'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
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
