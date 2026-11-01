import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { syncDraft } from '../../lib/mail-compose'
export default defineMcpTool({
  name: 'mail_draft_sync',
  title: 'Save draft to the mail server',
  description:
    'Synchronize an editable local draft into the configured IMAP Drafts folder so other mail clients can see it. This does not submit email.',
  ...toolHints('mail.write', false, true, false),
  inputSchema: { id: z.string().uuid() },
  handler: async p => await scopedResult('mail.write', async () => await syncDraft(p.id)),
})
