import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { tagSchema } from '../../lib/tags'
import { updateMailLabel } from '../../lib/mcp-mail'

const scope = 'mail.write'

export default defineMcpTool({
  name: 'mail_label_update',
  title: 'Edit a mail label definition',
  description:
    'Edit a label definition. Supply an integer priority to change its place in bundle order. Omitting priority preserves its saved rank. Use mail_label_change to alter message membership.',
  ...toolHints(scope, false, true, false),
  inputSchema: { id: objectId, ...tagSchema.shape },
  handler: p => scopedResult(scope, () => updateMailLabel(p.id, p)),
})
