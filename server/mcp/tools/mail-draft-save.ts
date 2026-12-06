import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { draftSchema, saveDraft } from '../../lib/mail-compose'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_draft_save',
  title: 'Save an email draft',
  description:
    'Save draft text, recipients and attachment selections using its current revision. A stale revision is rejected. This does not send email.',
  ...toolHints(scope, false, false, false),
  inputSchema: draftSchema.shape,
  handler: input => scopedResult(scope, () => saveDraft(input)),
})
