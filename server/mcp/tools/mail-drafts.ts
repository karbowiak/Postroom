import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { getDraft, listDrafts } from '../../lib/mail-compose'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_drafts',
  title: 'Read a draft or Outbox status',
  description:
    'List drafts and submission status, or read one draft including its current revision. sent-unfiled means SMTP accepted but its Sent copy is pending. uncertain must not be resent automatically.',
  ...toolHints(scope, false, true, false),
  inputSchema: { id: z.string().uuid().optional() },
  handler: input =>
    scopedResult(scope, async () => (input.id ? await getDraft(input.id) : { drafts: await listDrafts() })),
})
