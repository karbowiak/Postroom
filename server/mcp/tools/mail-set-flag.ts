import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { executeMailAction } from '../../lib/mail-actions'
export default defineMcpTool({
  name: 'mail_set_flag',
  title: 'Star or unstar mail',
  description: 'Explicitly set the IMAP Flagged/starred flag in Stalwart.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: {
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    flagged: z.boolean(),
    requestId: z.string().uuid(),
  },
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    return toolResult(
      await executeMailAction({
        messageIds: input.messageIds,
        action: input.flagged ? 'flag' : 'unflag',
        requestId: input.requestId,
      }),
    )
  },
})
