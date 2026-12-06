import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { tagActionSchema, changeTags } from '../../lib/tags'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_label_change',
  title: 'Apply or remove mail labels',
  description:
    'Apply/remove accepted labels or accept/reject AI suggestions. Accepted labels mirror to stable IMAP keywords through a persistent queue. Manual decisions override AI.',
  ...toolHints(scope, false, true, false),
  inputSchema: tagActionSchema.shape,
  handler: input => scopedResult(scope, () => changeTags(input)),
})
