import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { tagSchema, saveTag } from '../../lib/tags'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_label_create',
  title: 'Create a mail label',
  description:
    'Create a coloured mail label and optional bundle. Supply an integer priority or use the server default. Postroom assigns a stable IMAP keyword.',
  ...toolHints(scope, false, false, false),
  inputSchema: tagSchema.shape,
  handler: input => scopedResult(scope, () => saveTag(input)),
})
