import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { getDraft, listDrafts } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_drafts',
  title: 'Read a draft or Outbox status',
  description:
    'List drafts and submission status, or read one draft including its current revision. sent-unfiled means SMTP accepted but its Sent copy is pending. uncertain must not be resent automatically.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
  inputSchema: { id: z.string().uuid().optional() },
  handler: async input => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    return toolResult(input.id ? await getDraft(input.id) : { drafts: await listDrafts() })
  },
})
