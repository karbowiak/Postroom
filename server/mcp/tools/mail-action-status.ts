import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { getMailAction, mailActionHistory } from '../../lib/mail-actions'
export default defineMcpTool({
  name: 'mail_action_status',
  title: 'Read mail action history',
  description:
    'Read a mail action result by ID, or recent actions including partial and uncertain results. Reading this history changes no mail.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
  inputSchema: { id: z.string().uuid().optional() },
  handler: async input => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    return toolResult(input.id ? await getMailAction(input.id) : { actions: await mailActionHistory() })
  },
})
