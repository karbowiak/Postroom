import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { getMailAction, mailActionHistory } from '../../lib/mail-actions'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_action_status',
  title: 'Read mail action history',
  description:
    'Read a mail action result by ID, or recent actions including partial and uncertain results. Reading this history changes no mail.',
  ...toolHints(scope, false, true, false),
  inputSchema: { id: z.string().uuid().optional() },
  handler: input =>
    scopedResult(scope, async () =>
      input.id ? await getMailAction(input.id) : { actions: await mailActionHistory() },
    ),
})
