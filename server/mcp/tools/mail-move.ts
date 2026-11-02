import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { executeMailAction } from '../../lib/mail-actions'
export default defineMcpTool({
  name: 'mail_move',
  title: 'Move, archive, junk or trash mail',
  description:
    'Move messages. Destination is an existing folder path, or archive/trash/junk/not-junk to use configured special folders. Trash is recoverable, not permanent deletion. Moving into or out of junk can train server spam classification. With accountId naming another mail account, messages are copied there (confirmed by the server) and each original goes to its own account’s Trash; only standard flags travel, Postroom labels follow. The response includes partial failures; do not blindly retry an uncertain move.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: {
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    destination: z.string().min(1).max(512),
    requestId: z.string().uuid(),
    accountId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Mail account from mail_folders that owns the destination folder; omit to move within each message’s own account.',
      ),
  },
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    const role = ['archive', 'trash', 'junk', 'not-junk'].includes(input.destination)
      ? (input.destination as 'archive' | 'trash' | 'junk' | 'not-junk')
      : null
    return toolResult(
      await executeMailAction({
        messageIds: input.messageIds,
        action: role || 'move',
        folder: role ? undefined : input.destination,
        mailAccountId: input.accountId,
        requestId: input.requestId,
      }),
    )
  },
})
