import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { draftSchema, getDraft, queueSend } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_send',
  title: 'Send a reviewed email draft',
  description:
    'Submit the exact reviewed draft after its configured undo delay. First read it with mail_drafts. Echo its current revision, recipients, subject, text, attachmentIds and threading fields exactly so the approval payload reveals the message being sent. This sends email to external recipients. Repeated submission of the same draft never sends it twice. Check mail_drafts for final delivery state; queued is not delivered.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.send'] }] },
  inputSchema: draftSchema.shape,
  handler: async input => {
    const denied = mcpScopeDenied('mail.send')
    if (denied) return denied
    const saved = await getDraft(input.id)
    for (const key of [
      'to',
      'cc',
      'bcc',
      'subject',
      'text',
      'attachmentIds',
      'inReplyTo',
      'references',
    ] as const) {
      if (JSON.stringify(saved[key]) !== JSON.stringify(input[key])) {
        throw new Error('The draft differs from the approved send payload. Read and review it again.')
      }
    }
    return toolResult(await queueSend(input.id, input.revision))
  },
})
