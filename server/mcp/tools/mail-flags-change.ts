import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { changeMailFlags, validUserFlag } from '../../lib/mcp-imap'
export default defineMcpTool({
  name: 'mail_flags_change',
  title: 'Set IMAP flags or server keywords',
  description:
    'Explicitly add/remove Seen, Flagged, Answered, Draft system flags (with a leading backslash) or ordinary server keywords. Postroom-managed keywords must use mail_label_change; Deleted/Recent are forbidden. Use mail_move for trash/junk/archive. Returns per-message changes and partial failures. Reads never invoke this automatically.',
  ...toolHints('mail.write', false, true),
  inputSchema: {
    messageIds: z.array(objectId).min(1).max(100),
    flags: z.array(z.string().max(128).refine(validUserFlag)).min(1).max(20),
    add: z.boolean(),
  },
  handler: async p =>
    await scopedResult('mail.write', async () => await changeMailFlags(p.messageIds, p.flags, p.add)),
})
