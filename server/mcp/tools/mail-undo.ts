import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { undoMailAction } from '../../lib/mail-actions'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_undo',
  title: 'Undo a mail action',
  description:
    'Undo successful changes from a prior mail action. Refuses to overwrite newer message changes. Cannot recall sent mail; use mail_send_cancel during its undo window.',
  ...toolHints(scope, true, true, false),
  inputSchema: { actionId: z.string().uuid(), requestId: z.string().uuid() },
  handler: input => scopedResult(scope, () => undoMailAction(input.actionId, input.requestId)),
})
