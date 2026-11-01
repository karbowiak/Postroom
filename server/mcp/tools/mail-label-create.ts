import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { tagSchema, saveTag } from '../../lib/tags'
export default defineMcpTool({
  name: 'mail_label_create',
  title: 'Create a mail label',
  description:
    'Create a coloured mail label and optional bundle. Its stable IMAP keyword is assigned by Postroom.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: tagSchema.shape,
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    const result = await saveTag(input)
    return toolResult(result)
  },
})
