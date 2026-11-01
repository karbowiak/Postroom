import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { discardVersionedDraft } from '../../lib/mcp-mail'
export default defineMcpTool({
  name: 'mail_draft_delete',
  title: 'Discard an email draft',
  description:
    'Discard an editable draft using its current revision from mail_drafts. Removes its saved server draft copy and attachments. Refuses stale revisions and concurrent draft synchronization. Does not delete sent mail. Queued sends must be cancelled first.',
  ...toolHints('mail.write', true, true, false),
  inputSchema: { id: z.string().uuid(), revision: z.number().int().nonnegative() },
  handler: async p =>
    await scopedResult('mail.write', async () => await discardVersionedDraft(p.id, p.revision)),
})
