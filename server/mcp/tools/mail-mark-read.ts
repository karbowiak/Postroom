import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { executeMailAction } from '../../lib/mail-actions'
export default defineMcpTool({
  name: 'mail_mark_read',
  title: 'Mark mail read or unread',
  description:
    'Explicitly set read status in Stalwart. Ordinary mail_get/search never mark messages read. Supply a new UUID requestId for each intended operation.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: {
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    read: z.boolean(),
    requestId: z.string().uuid(),
  },
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    return toolResult(
      await executeMailAction({
        messageIds: input.messageIds,
        action: input.read ? 'read' : 'unread',
        requestId: input.requestId,
      }),
    )
  },
})
