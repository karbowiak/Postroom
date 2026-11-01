import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { draftSchema, saveDraft } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_draft_save',
  title: 'Save an email draft',
  description:
    'Save draft text, recipients and attachment selections using its current revision. A stale revision is rejected. This does not send email.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: draftSchema.shape,
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    return toolResult(await saveDraft(input))
  },
})
