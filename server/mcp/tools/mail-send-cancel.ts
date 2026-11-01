import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { cancelSend } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_send_cancel',
  title: 'Cancel queued sending',
  description: 'Cancel a message during the undo-send window, before SMTP submission starts.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.send'] }] },
  inputSchema: { id: z.string().uuid() },
  handler: async input => {
    const denied = mcpScopeDenied('mail.send')
    if (denied) return denied
    return toolResult(await cancelSend(input.id))
  },
})
