import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { cancelSend } from '../../lib/mail-compose'

const scope = 'mail.send'

export default defineMcpTool({
  name: 'mail_send_cancel',
  title: 'Cancel queued sending',
  description: 'Cancel a message during the undo-send window, before SMTP submission starts.',
  ...toolHints(scope, false, false, false),
  inputSchema: { id: z.string().uuid() },
  handler: input => scopedResult(scope, () => cancelSend(input.id)),
})
