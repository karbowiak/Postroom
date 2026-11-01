import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { deleteUnusedLabel } from '../../lib/mcp-mail'
export default defineMcpTool({
  name: 'mail_label_delete',
  title: 'Delete an unused label definition',
  description:
    'Delete a label definition only after it has no annotations and no pending keyword work. Refuses deletion while any message decision or server mirroring work would be lost. Remove memberships and complete mirroring first.',
  ...toolHints('mail.write', true, true, false),
  inputSchema: { id: objectId },
  handler: async p => await scopedResult('mail.write', async () => await deleteUnusedLabel(p.id)),
})
