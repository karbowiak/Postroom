import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { createDraft } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_draft_create',
  title: 'Start a new message, reply or forward',
  description:
    'Create an editable draft. Reply/all use Reply-To and original threading headers and exclude your own address. Forward copies eligible attachments. This never sends email.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: {
    mode: z.enum(['new', 'reply', 'reply-all', 'forward']).default('new'),
    messageId: z.number().int().positive().optional(),
    creationId: z
      .string()
      .uuid()
      .optional()
      .describe('For new drafts only: reuse this UUID when retrying to avoid duplicate drafts.'),
    accountId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Mail account from mail_folders to send from. Replies default to the receiving account, new mail to the default one.',
      ),
  },
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    return toolResult(await createDraft(input.mode, input.messageId, input.creationId, input.accountId))
  },
})
