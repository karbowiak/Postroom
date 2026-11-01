import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { tagSchema } from '../../lib/tags'
import { updateMailLabel } from '../../lib/mcp-mail'
export default defineMcpTool({
  name: 'mail_label_update',
  title: 'Edit a mail label definition',
  description:
    'Rename/recolor a label or change its description and bundle membership. Its stable IMAP keyword remains unchanged; use mail_label_change to alter message membership.',
  ...toolHints('mail.write', false, true, false),
  inputSchema: { id: objectId, ...tagSchema.shape },
  handler: async p => await scopedResult('mail.write', async () => await updateMailLabel(p.id, p)),
})
