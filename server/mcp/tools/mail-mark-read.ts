import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { executeMailAction } from '../../lib/mail-actions'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_mark_read',
  title: 'Mark mail read or unread',
  description:
    'Explicitly set read status in Stalwart. Ordinary mail_get/search never mark messages read. Supply a new UUID requestId for each intended operation.',
  ...toolHints(scope, false, true, false),
  inputSchema: {
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    read: z.boolean(),
    requestId: z.string().uuid(),
  },
  handler: input =>
    scopedResult(scope, () =>
      executeMailAction({
        messageIds: input.messageIds,
        action: input.read ? 'read' : 'unread',
        requestId: input.requestId,
      }),
    ),
})
