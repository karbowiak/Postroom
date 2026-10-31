import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { undoMailAction } from '../../lib/mail-actions'
export default defineMcpTool({
  name: 'mail_undo',
  title: 'Undo a mail action',
  description:
    'Undo successful changes from a prior mail action. Refuses to overwrite newer message changes. Cannot recall sent mail; use mail_send_cancel during its undo window.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: { actionId: z.string().uuid(), requestId: z.string().uuid() },
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    return toolResult(await undoMailAction(input.actionId, input.requestId))
  },
})
