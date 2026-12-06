import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { executeMailAction } from '../../lib/mail-actions'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_set_flag',
  title: 'Star or unstar mail',
  description: 'Explicitly set the IMAP Flagged/starred flag in Stalwart.',
  ...toolHints(scope, false, true, false),
  inputSchema: {
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    flagged: z.boolean(),
    requestId: z.string().uuid(),
  },
  handler: input =>
    scopedResult(scope, () =>
      executeMailAction({
        messageIds: input.messageIds,
        action: input.flagged ? 'flag' : 'unflag',
        requestId: input.requestId,
      }),
    ),
})
